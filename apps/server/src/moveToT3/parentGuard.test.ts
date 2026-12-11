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

import { POSIX_GUARD_SCRIPT, startParentGuard } from "./parentGuard.ts";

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
const idle = ["-e", "setInterval(() => {}, 1 << 30)"];

/**
 * A stand-in mover: starts the guard, then a stand-in engine through it that shares the test's
 * output pipe and whose own child outlives it. `when` says when the mover dies: right after
 * starting the engine, or once the guard watches it and the engine itself has exited. The pipe
 * closes only once every process holding it has exited.
 */
const parentScript = (guardModule: string, when: "at-spawn" | "armed") => `
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
import { startParentGuard } from ${JSON.stringify(guardModule)};
const guard = await startParentGuard({ platform: process.platform, systemRoot: process.env.SystemRoot });
const engine = guard.spawnEngine(
  process.execPath,
  // On Windows the child is detached, so Node's own job, which ends with the engine, cannot be
  // what stops it; on POSIX it stays in the engine's process group.
  ["-e", 'require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1 << 30)"], { stdio: ["ignore", "inherit", "ignore"], detached: process.platform === "win32" }).on("spawn", () => setTimeout(() => process.exit(0), 50))'],
  { stdio: ["ignore", "inherit", "ignore"] },
);
${
  when === "at-spawn"
    ? // Dies in the same turn, before the guard can answer: its answer then meets a closed pipe.
      'require("node:fs").writeSync(1, "started\\n"); process.kill(process.pid, "SIGKILL");'
    : `engine.on("spawn", () => guard.arm(engine.pid));
engine.on("exit", () => process.stdout.write("started\\n"));`
}
setInterval(() => {}, 1 << 30);
`;

/** Runs the stand-in mover, kills it outright once it reports, and waits for its pipe to close. */
const runParent = (when: "at-spawn" | "armed") =>
  Effect.promise(async () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "parent-guard-"));
    try {
      const script = NodePath.join(dir, "parent.mjs");
      const guardModule = NodeURL.pathToFileURL(
        NodePath.join(import.meta.dirname, "parentGuard.ts"),
      ).href;
      NodeFS.writeFileSync(script, parentScript(guardModule, when));
      const parent = NodeChildProcess.spawn(process.execPath, [script], {
        stdio: ["ignore", "pipe", "inherit"],
      });
      const closed = new Promise<void>((resolve) => parent.stdout.on("end", resolve));
      let output = "";
      await new Promise<void>((resolve) =>
        parent.stdout.on("data", (chunk) => {
          output += String(chunk);
          if (output.includes("started")) resolve();
        }),
      );
      parent.kill("SIGKILL");
      // Ends only when the engine and its surviving child, which hold the pipe too, have exited.
      await closed;
      return output;
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

describe("startParentGuard", () => {
  it.live("stops the engine when the mover dies the moment it has started it", () =>
    Effect.map(runParent("at-spawn"), (output) => expect(output).toBe("started\n")),
  );

  it.live("stops the engine's whole tree when the mover is killed once it is armed", () =>
    Effect.map(runParent("armed"), (output) => expect(output).toBe("started\n")),
  );

  it.live("fails before any engine starts when the guard cannot run", () =>
    Effect.promise(async () => {
      const error = await startParentGuard({ platform, systemRoot, unavailable: true }).then(
        () => undefined,
        (cause: unknown) => cause,
      );
      expect(String(error)).toContain("guard process could not start");
    }),
  );

  it.live("leaves the engine alone once disarmed, and ends when abandoned", () =>
    Effect.promise(async () => {
      const guard = await startParentGuard({ platform, systemRoot });
      const engine = guard.spawnEngine(process.execPath, idle, {
        stdio: ["ignore", "ignore", "ignore"],
      });
      try {
        await new Promise((resolve) => engine.once("spawn", resolve));
        await guard.arm(engine.pid!);
        // The answer has already arrived; asking again must not wait for another.
        await guard.arm(engine.pid!);
        guard.disarm();
        await guard.closed;
        expect(alive(engine.pid!)).toBe(true);
      } finally {
        engine.kill("SIGKILL");
      }
      const unused = await startParentGuard({ platform, systemRoot });
      unused.abandon();
      await unused.closed;
    }),
  );

  it.live.runIf(platform === "win32")(
    "refuses to start the engine, and stops it, when Windows cannot put it in the guard's job",
    () =>
      Effect.promise(async () => {
        const guard = await startParentGuard({ platform, systemRoot });
        guard.abandon();
        let started: NodeChildProcess.ChildProcess | undefined;
        expect(() => {
          started = guard.spawnEngine(process.execPath, idle, {
            stdio: ["ignore", "ignore", "ignore"],
          });
        }).toThrow("would not put T3 Code under the move's control");
        expect(started).toBeUndefined();
      }),
  );

  it.live.skipIf(platform === "win32")(
    "still stops the engine when its answer meets the mover's closed pipe",
    () =>
      Effect.promise(async () => {
        const guard = NodeChildProcess.spawn("/bin/sh", ["-c", POSIX_GUARD_SCRIPT], {
          stdio: ["pipe", "pipe", "ignore"],
          detached: true,
        });
        await new Promise((resolve) => guard.stdout.once("data", resolve));
        // The mover is gone: nobody reads the guard's answers any more.
        guard.stdout.destroy();
        const engine = NodeChildProcess.spawn(process.execPath, idle, {
          stdio: "ignore",
          detached: true,
        });
        const stopped = new Promise((resolve) => engine.once("exit", resolve));
        try {
          await new Promise((resolve) => engine.once("spawn", resolve));
          guard.stdin.end(`${engine.pid}\n`);
          await stopped;
        } finally {
          engine.kill("SIGKILL");
        }
      }),
  );
});
