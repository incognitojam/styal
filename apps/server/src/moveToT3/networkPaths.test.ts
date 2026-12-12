// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeOS from "node:os";

import { describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { expect } from "vite-plus/test";

import {
  findNetworkPaths,
  isNetworkFolder,
  isNetworkMount,
  isUncPath,
  mountOf,
  parseMacMount,
  parseMountInfo,
} from "./networkPaths.ts";

const platform = HostProcess.Platform.defaultValue();

describe("network path detection", () => {
  it("reads network mounts from the Linux and macOS mount tables by text alone", () => {
    const linux = parseMountInfo(
      [
        "22 1 0:21 / / rw,relatime shared:1 - ext4 /dev/sda1 rw",
        "40 22 0:35 / /mnt/team\\040share rw,relatime shared:9 - cifs //files/team rw",
        "41 22 0:36 / /net rw,relatime shared:10 - autofs /etc/auto.net rw",
      ].join("\n"),
    );
    expect(linux).toEqual([
      { mountPoint: "/", type: "ext4" },
      { mountPoint: "/mnt/team share", type: "cifs" },
      { mountPoint: "/net", type: "autofs" },
    ]);
    const mac = parseMacMount(
      [
        "/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)",
        "//person@files/team on /Volumes/team (smbfs, nodev, nosuid, mounted by person)",
      ].join("\n"),
    );
    expect(mac).toEqual([
      { mountPoint: "/", type: "apfs" },
      { mountPoint: "/Volumes/team", type: "smbfs" },
    ]);
    for (const [path, mounts, network] of [
      ["/mnt/team share/app", linux, true],
      ["/mnt/team sharepoint", linux, false],
      ["/net/files/repo", linux, true],
      ["/home/person/repo", linux, false],
      ["/Volumes/team/app", mac, true],
      ["/Users/person/app", mac, false],
    ] as const)
      expect(isNetworkMount(mountOf(path, mounts))).toBe(network);
  });

  it("recognises UNC paths from their text", () => {
    for (const path of ["\\\\files\\team\\app", "//files/team/app", "\\\\?\\UNC\\files\\team"])
      expect(isUncPath(path)).toBe(true);
    for (const path of ["C:\\Users\\person\\app", "\\\\?\\C:\\app", "\\\\.\\pipe\\x", "/home/app"])
      expect(isUncPath(path)).toBe(false);
  });

  it.skipIf(platform === "win32")("finds no network path among local folders here", () => {
    expect(findNetworkPaths([NodeOS.tmpdir()], platform)).toEqual({
      paths: [],
      complete: true,
    });
  });

  it.skipIf(platform !== "win32")(
    "finds UNC paths and mapped network drives, but not local drives",
    () => {
      expect(findNetworkPaths(["\\\\localhost\\C$\\app", "C:\\app"], platform).paths).toEqual([
        "\\\\localhost\\C$\\app",
      ]);
      const mapped = NodeChildProcess.spawnSync("net", ["use", "T:", "\\\\localhost\\C$"]);
      expect(mapped.status).toBe(0);
      try {
        expect(findNetworkPaths(["T:\\app", "\\\\?\\T:\\app"], platform).paths).toEqual([
          "T:\\app",
          "\\\\?\\T:\\app",
        ]);
      } finally {
        NodeChildProcess.spawnSync("net", ["use", "T:", "/delete", "/y"]);
      }
    },
  );

  it("counts a share mounted inside a local folder, case on macOS, and FUSE file systems", () => {
    const mounts = [
      { mountPoint: "/", type: "ext4" },
      { mountPoint: "/home/person/repo/.git", type: "nfs4" },
      { mountPoint: "/Volumes/Team", type: "smbfs" },
      { mountPoint: "/mnt/vault", type: "fuse.gocryptfs" },
    ];
    expect(isNetworkFolder("/home/person/repo", mounts)).toBe(true);
    expect(isNetworkFolder("/home/person/other", mounts)).toBe(false);
    expect(isNetworkFolder("/mnt/vault/app", mounts)).toBe(true);
    expect(
      findNetworkPaths(["/volumes/team/app"], "darwin", { readMounts: () => mounts }).paths,
    ).toEqual(["/volumes/team/app"]);
  });

  it("reports an incomplete answer instead of failing when the system cannot be asked", () => {
    const unreadable = () => {
      throw new Error("mount table unavailable");
    };
    expect(findNetworkPaths(["/home/person/repo"], "linux", { readMounts: unreadable })).toEqual({
      paths: [],
      complete: false,
    });
  });

  it("reports an incomplete answer when the system answers that it does not know", () => {
    // GetDriveTypeW returns 0 for a drive whose type it cannot determine.
    expect(
      findNetworkPaths(["\\\\files\\team\\app", "Q:\\app"], "win32", { driveType: () => 0 }),
    ).toEqual({ paths: ["\\\\files\\team\\app"], complete: false });
    expect(findNetworkPaths(["/home/person/repo"], "linux", { readMounts: () => [] })).toEqual({
      paths: [],
      complete: false,
    });
  });
});
