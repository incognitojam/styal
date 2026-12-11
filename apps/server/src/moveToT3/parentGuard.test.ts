// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import { expect } from "vite-plus/test";

import { startParentGuard } from "./parentGuard.ts";

const platform = HostProcess.Platform.defaultValue();
const systemRoot = HostProcess.Environment.defaultValue().SystemRoot;
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// A stand-in mover: starts the guard, then a stand-in engine sharing the test's output pipe whose
// own child outlives it, arms the guard, and reports once the engine itself has exited. The pipe
// closes only once every one of them has exited.
const parentScript = (guardModule: string) => `
import * as ChildProcess from "node:child_process";
import { startParentGuard } from ${JSON.stringify(guardModule)};
const guard = await startParentGuard({ platform: process.platform, systemRoot: process.env.SystemRoot });
const engine = ChildProcess.spawn(
  process.execPath,
  ["-e", 'require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1 << 30)"], { stdio: ["ignore", "inherit", "ignore"] }).on("spawn", () => process.exit(0))'],
  { stdio: ["ignore", "inherit", "ignore"], detached: process.platform !== "win32" },
);
engine.on("spawn", () => guard.arm(engine.pid));
engine.on("exit", () => process.stdout.write("armed\\n"));
setInterval(() => {}, 1 << 30);
`;

describe("startParentGuard", () => {
  it.live("stops the engine's whole tree when the mover is killed outright", () =>
    Effect.promise(async () => {
      const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "parent-guard-"));
      try {
        const script = NodePath.join(dir, "parent.mjs");
        const guardModule = NodeURL.pathToFileURL(
          NodePath.join(import.meta.dirname, "parentGuard.ts"),
        ).href;
        NodeFS.writeFileSync(script, parentScript(guardModule));
        const parent = NodeChildProcess.spawn(process.execPath, [script], {
          stdio: ["ignore", "pipe", "inherit"],
        });
        const closed = new Promise<void>((resolve) => parent.stdout.on("end", resolve));
        let output = "";
        await new Promise<void>((resolve) =>
          parent.stdout.on("data", (chunk) => {
            output += String(chunk);
            if (output.includes("armed")) resolve();
          }),
        );
        parent.kill("SIGKILL");
        // Ends only when the engine's surviving child, which also holds the pipe, has exited.
        await closed;
        expect(output).toBe("armed\n");
      } finally {
        NodeFS.rmSync(dir, { recursive: true, force: true });
      }
    }),
  );

  it.live("fails before any engine starts when the guard cannot run", () =>
    Effect.promise(async () => {
      const error = await startParentGuard({
        platform,
        systemRoot: "Z:\\missing",
        shell: "/missing/sh",
      }).then(
        () => undefined,
        (cause: unknown) => cause,
      );
      expect(String(error)).toContain("guard process could not start");
    }),
  );

  it.live("leaves the engine alone once disarmed", () =>
    Effect.promise(async () => {
      const engine = NodeChildProcess.spawn(
        process.execPath,
        ["-e", "setInterval(() => {}, 1 << 30)"],
        { stdio: "ignore", detached: platform !== "win32" },
      );
      try {
        await new Promise((resolve) => engine.once("spawn", resolve));
        const guard = await startParentGuard({ platform, systemRoot });
        await guard.arm(engine.pid!);
        guard.disarm();
        await guard.closed;
        expect(alive(engine.pid!)).toBe(true);
      } finally {
        engine.kill("SIGKILL");
      }
    }),
  );
});
