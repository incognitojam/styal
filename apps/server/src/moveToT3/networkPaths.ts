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
export function mountOf(path: string, mounts: ReadonlyArray<Mount>) {
  let best: Mount | undefined;
  for (const mount of mounts) {
    const root = mount.mountPoint.endsWith("/") ? mount.mountPoint : `${mount.mountPoint}/`;
    if (
      (path === mount.mountPoint || path.startsWith(root)) &&
      mount.mountPoint.length >= (best?.mountPoint.length ?? -1)
    )
      best = mount;
  }
  return best;
}

export const isNetworkMount = (mount: Mount | undefined) =>
  mount !== undefined && NETWORK_TYPES.has(mount.type.toLowerCase());

/** `\\server\share\…` and `\\?\UNC\server\…`, but not `\\?\C:\…` or a device such as `\\.\…`. */
export const isUncPath = (path: string) =>
  /^[\\/]{2}\?[\\/]UNC[\\/]/iu.test(path) || /^[\\/]{2}(?![?.][\\/])[^\\/]/u.test(path);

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
 * The paths among `paths` that live on another machine: UNC paths and mapped network drives on
 * Windows, network and automounted file systems on macOS and Linux. A link from a local folder
 * onto a share cannot be seen without following it, which would reach the share, so it is not.
 */
export function findNetworkPaths(paths: ReadonlyArray<string>, platform: NodeJS.Platform) {
  if (platform === "win32") {
    const driveType = windowsDriveTypes();
    return paths.filter((path) => {
      if (isUncPath(path)) return true;
      const drive = /^([a-z]):[\\/]/iu.exec(path)?.[1];
      return drive !== undefined && driveType(drive) === DRIVE_REMOTE;
    });
  }
  const mounts =
    platform === "linux"
      ? parseMountInfo(NodeFS.readFileSync("/proc/self/mountinfo", "utf8"))
      : platform === "darwin"
        ? parseMacMount(NodeChildProcess.execFileSync("/sbin/mount", { encoding: "utf8" }))
        : [];
  return paths.filter((path) => isNetworkMount(mountOf(NodePath.posix.normalize(path), mounts)));
}
