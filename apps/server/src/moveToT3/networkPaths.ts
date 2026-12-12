// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

/**
 * File systems whose files live on another machine, by the type the mount table names. A mount
 * point of an automounter (`autofs`) is one too: reaching below it mounts a remote share.
 */
const NETWORK_TYPES = new Set([
  "nfs",
  "nfs4",
  "cifs",
  "smb",
  "smb2",
  "smb3",
  "smbfs",
  "afpfs",
  "webdav",
  "davfs",
  "ncpfs",
  "afs",
  "ceph",
  "glusterfs",
  "9p",
  "autofs",
  "fuse.sshfs",
  "fuse.rclone",
  "fuse.s3fs",
  "fuse.davfs",
  "macfuse",
  "osxfuse",
]);

export interface Mount {
  readonly mountPoint: string;
  readonly type: string;
}

/** Linux `/proc/self/mountinfo`: the fifth field is the mount point, the type follows ` - `. */
export function parseMountInfo(text: string): ReadonlyArray<Mount> {
  return text.split("\n").flatMap((line) => {
    const [before, after] = line.split(" - ");
    const mountPoint = before?.split(" ")[4];
    const type = after?.split(" ")[0];
    if (!mountPoint || !type) return [];
    // Spaces and the like are written as octal escapes.
    return [
      {
        mountPoint: mountPoint.replace(/\\([0-7]{3})/gu, (_, octal: string) =>
          String.fromCharCode(Number.parseInt(octal, 8)),
        ),
        type,
      },
    ];
  });
}

/** macOS `mount`: `<source> on <mount point> (<type>, <options>)`. */
export function parseMacMount(text: string): ReadonlyArray<Mount> {
  return text.split("\n").flatMap((line) => {
    const match = / on (.+) \(([^,)]+)/u.exec(line);
    return match ? [{ mountPoint: match[1]!, type: match[2]! }] : [];
  });
}

/** The mount holding `path` by its text alone, so nothing on that path is touched. */
export function mountOf(path: string, mounts: ReadonlyArray<Mount>, caseInsensitive = false) {
  const fold = (text: string) => (caseInsensitive ? text.toLowerCase() : text);
  let best: Mount | undefined;
  for (const mount of mounts) {
    const point = fold(mount.mountPoint);
    const root = point.endsWith("/") ? point : `${point}/`;
    if (
      (fold(path) === point || fold(path).startsWith(root)) &&
      mount.mountPoint.length >= (best?.mountPoint.length ?? -1)
    )
      best = mount;
  }
  return best;
}

/** Listed network types, and any FUSE file system, which may well be remote. */
export const isNetworkMount = (mount: Mount | undefined) =>
  mount !== undefined &&
  (NETWORK_TYPES.has(mount.type.toLowerCase()) || /^fuse(\.|$)/iu.test(mount.type));

/**
 * Whether reading `folder` can reach another machine: it lies on a network mount, or a network
 * mount sits inside it (such as a `.git` folder on a share), which stock may read too.
 */
export function isNetworkFolder(
  folder: string,
  mounts: ReadonlyArray<Mount>,
  caseInsensitive = false,
) {
  if (isNetworkMount(mountOf(folder, mounts, caseInsensitive))) return true;
  const fold = (text: string) => (caseInsensitive ? text.toLowerCase() : text);
  const inside = fold(folder.endsWith("/") ? folder : `${folder}/`);
  return mounts.some((mount) => isNetworkMount(mount) && fold(mount.mountPoint).startsWith(inside));
}

/** `\\server\share\…` and `\\?\UNC\server\…`, but not `\\?\C:\…` or a device such as `\\.\…`. */
export const isUncPath = (path: string) =>
  /^[\\/]{2}\?[\\/]UNC[\\/]/iu.test(path) || /^[\\/]{2}(?![?.][\\/])[^\\/]/u.test(path);

const DRIVE_UNKNOWN = 0;
const DRIVE_NO_ROOT_DIR = 1;
const DRIVE_REMOTE = 4;
// A single-executable server resolves packages on disk only through `require`.
const requireForFfi = NodeModule.createRequire(import.meta.url);

/** Windows' type for a drive letter, asked of the local redirector rather than the server. */
function windowsDriveTypes() {
  const cache = new Map<string, number>();
  let api: ((root: string) => number) | undefined;
  return (drive: string) => {
    const root = `${drive.toUpperCase()}:\\`;
    if (!cache.has(root)) {
      if (api === undefined) {
        const { DataType, load, open } = requireForFfi("ffi-rs") as typeof import("ffi-rs");
        open({ library: "t3-kernel32", path: "kernel32.dll" });
        api = (value) =>
          load({
            library: "t3-kernel32",
            funcName: "GetDriveTypeW",
            retType: DataType.I32,
            paramsType: [DataType.WString],
            paramsValue: [value],
          }) as number;
      }
      cache.set(root, api(root));
    }
    return cache.get(root)!;
  };
}

/**
 * The paths whose folders are on another machine, as far as the system says. A link from a local
 * folder onto a share is not followed, since that would reach the share. `complete` is false when
 * the system could not be asked.
 */
export function findNetworkPaths(
  paths: ReadonlyArray<string>,
  platform: NodeJS.Platform,
  probes: {
    readonly readMounts?: () => ReadonlyArray<Mount>;
    readonly driveType?: (drive: string) => number;
  } = {},
): { readonly paths: ReadonlyArray<string>; readonly complete: boolean } {
  const readMounts =
    probes.readMounts ??
    (() =>
      platform === "linux"
        ? parseMountInfo(NodeFS.readFileSync("/proc/self/mountinfo", "utf8"))
        : parseMacMount(
            NodeChildProcess.execFileSync("/sbin/mount", { encoding: "utf8", timeout: 5000 }),
          ));
  if (platform === "win32") {
    let driveType: (drive: string) => number;
    try {
      driveType = probes.driveType ?? windowsDriveTypes();
    } catch {
      return { paths: paths.filter(isUncPath), complete: false };
    }
    let complete = true;
    const remote = paths.filter((path) => {
      if (isUncPath(path)) return true;
      // `\\?\T:\…` names drive T: as well.
      const drive = /^(?:[\\/]{2}\?[\\/])?([a-z]):[\\/]/iu.exec(path)?.[1];
      if (drive === undefined) return false;
      let type: number;
      try {
        type = driveType(drive);
      } catch {
        type = DRIVE_UNKNOWN;
      }
      // Windows could not say what the drive is: neither local nor remote is known.
      if (type === DRIVE_UNKNOWN || type === DRIVE_NO_ROOT_DIR) complete = false;
      return type === DRIVE_REMOTE;
    });
    return { paths: remote, complete };
  }
  if (platform !== "linux" && platform !== "darwin") return { paths: [], complete: false };
  let mounts: ReadonlyArray<Mount>;
  try {
    mounts = readMounts();
  } catch {
    return { paths: [], complete: false };
  }
  return {
    paths: paths.filter((path) =>
      isNetworkFolder(NodePath.posix.normalize(path), mounts, platform === "darwin"),
    ),
    // A listing without the root file system was not read in full.
    complete: mounts.some((mount) => mount.mountPoint === "/"),
  };
}
