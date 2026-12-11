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
const idle = ["-e", "setInterval(() => {}, 1 << 30)"];

/**
 * A stand-in mover whose stand-in engine shares the test's output pipe and first starts a child
 * that outlives it. The mover dies inside the call that creates the engine, or once the guard
 * watches it and the engine has exited. The pipe closes once every process holding it has exited.
 */
type Death = "at-spawn" | "armed" | "after-boot" | "after-disarm";

/** Started detached by the mover after first boot; says so once the mover's pipe to it closes. */
const laterProcess = [
  "-e",
  "process.stdin.resume(); process.stdin.on('end', () => process.stdout.write('survived ' + process.pid + '\\n'))",
];

const parentScript = (guardModule: string, when: Death) => `
import { createRequire, syncBuiltinESMExports } from "node:module";
const require = createRequire(import.meta.url);
import { startParentGuard } from ${JSON.stringify(guardModule)};
const guard = await startParentGuard({ platform: process.platform, systemRoot: process.env.SystemRoot });
${
  when === "at-spawn"
    ? // Before the guard can do anything more with the engine, or answer on POSIX.
      `const childProcess = require("node:child_process");
const spawn = childProcess.spawn;
childProcess.spawn = (...args) => {
  spawn(...args);
  require("node:fs").writeSync(1, "started\\n");
  process.kill(process.pid, "SIGKILL");
};
syncBuiltinESMExports();`
    : ""
}
const engine = guard.spawnEngine(
  process.execPath,
  ${
    when === "after-boot" || when === "after-disarm"
      ? '["-e", ""]'
      : // On Windows the child is detached, so Node's own job, which ends with the engine, cannot
        // be what stops it; on POSIX it stays in the engine's process group.
        `["-e", 'require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1 << 30)"], { stdio: ["ignore", "inherit", "ignore"], detached: process.platform === "win32" }).on("spawn", () => setTimeout(() => process.exit(0), 50))']`
  },
  { stdio: ["ignore", "inherit", "ignore"] },
);
${
  when === "armed"
    ? `engine.on("spawn", () => guard.arm(engine.pid));
engine.on("exit", () => process.stdout.write("started\\n"));`
    : when === "after-boot" || when === "after-disarm"
      ? `engine.on("spawn", () => guard.arm(engine.pid));
engine.on("exit", () => {
  ${when === "after-disarm" ? "guard.disarm();" : ""}
  // Detached, so Node's own job, which ends with this process, is not what decides its fate.
  require("node:child_process")
    .spawn(process.execPath, ${JSON.stringify(laterProcess)}, { stdio: ["pipe", "inherit", "ignore"], detached: true })
    .on("spawn", () => process.stdout.write("started\\n"));
});`
      : ""
}
setInterval(() => {}, 1 << 30);
`;

/**
 * Runs the stand-in mover, kills it outright once it reports, and waits for its pipe to close.
 * A process it started after first boot must say it outlived the mover, and is then ended here.
 */
const runParent = (when: Death) =>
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
      const said = (pattern: RegExp) =>
        new Promise<RegExpExecArray>((resolve) => {
          const check = () => {
            const match = pattern.exec(output);
            if (match) resolve(match);
          };
          check();
          parent.stdout.on("data", check);
        });
      parent.stdout.on("data", (chunk) => {
        output += String(chunk);
      });
      await said(/started/u);
      parent.kill("SIGKILL");
      if (when === "after-boot" || when === "after-disarm") {
        const [, later] = await said(/survived (\d+)/u);
        process.kill(Number(later), "SIGKILL");
      }
      // Ends only when every process holding the pipe has exited.
      await closed;
      return output;
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

describe("startParentGuard", () => {
  it.live(
    "stops the engine and what it starts when the mover dies as the engine comes to exist",
    () => Effect.map(runParent("at-spawn"), (output) => expect(output).toBe("started\n")),
  );

  it.live("stops the engine's whole tree when the mover is killed once it is armed", () =>
    Effect.map(runParent("armed"), (output) => expect(output).toBe("started\n")),
  );

  it.live("leaves what the mover starts after first boot running when it dies", () =>
    Effect.map(runParent("after-boot"), (output) =>
      expect(output).toMatch(/^started\nsurvived \d+\n$/u),
    ),
  );

  it.live("leaves what the mover starts after a disarm running when it dies", () =>
    Effect.map(runParent("after-disarm"), (output) =>
      expect(output).toMatch(/^started\nsurvived \d+\n$/u),
    ),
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

  it.live("answers each arming, and ends when disarmed or abandoned", () =>
    Effect.promise(async () => {
      const guard = await startParentGuard({ platform, systemRoot });
      const engine = guard.spawnEngine(process.execPath, idle, {
        stdio: ["ignore", "ignore", "ignore"],
      });
      const exited = new Promise((resolve) => engine.once("exit", resolve));
      try {
        await new Promise((resolve) => engine.once("spawn", resolve));
        await guard.arm(engine.pid!);
        // The answer has already arrived; asking again must not wait for another.
        await guard.arm(engine.pid!);
      } finally {
        engine.kill("SIGKILL");
      }
      await exited;
      guard.disarm();
      await guard.closed;
      expect(guard.ended()).toBe(false);
      const unused = await startParentGuard({ platform, systemRoot });
      unused.abandon();
      await unused.closed;
    }),
  );

  it.live.runIf(platform === "win32")("starts no engine once the guard is released", () =>
    Effect.promise(async () => {
      const guard = await startParentGuard({ platform, systemRoot });
      guard.abandon();
      let started: NodeChildProcess.ChildProcess | undefined;
      expect(() => {
        started = guard.spawnEngine(process.execPath, idle, {
          stdio: ["ignore", "ignore", "ignore"],
        });
      }).toThrow("would not be under the move's control");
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
