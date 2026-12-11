// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeOS from "node:os";

import { describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { expect } from "vite-plus/test";

import {
  findNetworkPaths,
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
    expect(findNetworkPaths([NodeOS.tmpdir(), "/"], platform)).toEqual([]);
  });

  it.skipIf(platform !== "win32")(
    "finds UNC paths and mapped network drives, but not local drives",
    () => {
      expect(findNetworkPaths(["\\\\localhost\\C$\\app", "C:\\app"], platform)).toEqual([
        "\\\\localhost\\C$\\app",
      ]);
      const mapped = NodeChildProcess.spawnSync("net", ["use", "T:", "\\\\localhost\\C$"]);
      expect(mapped.status).toBe(0);
      try {
        expect(findNetworkPaths(["T:\\app"], platform)).toEqual(["T:\\app"]);
      } finally {
        NodeChildProcess.spawnSync("net", ["use", "T:", "/delete", "/y"]);
      }
    },
  );
});
