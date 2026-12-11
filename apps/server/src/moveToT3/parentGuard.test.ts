// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type * as NodeStream from "node:stream";
import * as NodeURL from "node:url";

import { describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import { expect, vi } from "vite-plus/test";

import { confirmWithin, engineLauncher, groupGone, startParentGuard } from "./parentGuard.ts";

const platform = HostProcess.Platform.defaultValue();
const systemRoot = HostProcess.Environment.defaultValue().SystemRoot;
const idle = ["-e", "setInterval(() => {}, 1 << 30)"];

/**
 * A stand-in mover whose stand-in engine shares the test's output pipe and first starts a child
 * that outlives it. The mover dies inside the call that creates the engine, or once the guard
 * watches it and the engine has exited. The pipe closes once every process holding it has exited.
 */
type Death = "at-spawn" | "armed" | "armed-past-term" | "after-boot" | "after-disarm";

/** Started detached by the mover after first boot; says so, and exits, once the mover's pipe to it closes. */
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
const engine = await guard.spawnEngine(
  process.execPath,
  ${
    when === "after-boot" || when === "after-disarm"
      ? '["-e", ""]'
      : // On Windows the child is detached, so Node's own job, which ends with the engine, cannot
        // be what stops it; on POSIX it stays in the engine's process group.
        `["-e", 'require("node:child_process").spawn(process.execPath, ["-e", "${when === "armed-past-term" ? "process.on(\\'SIGTERM\\', () => {}); " : ""}setInterval(() => {}, 1 << 30)"], { stdio: ["ignore", "inherit", "ignore"], detached: process.platform === "win32" }).on("spawn", () => setTimeout(() => process.exit(0), 50))']`
  },
  { stdio: ["ignore", "inherit", "ignore"] },
);
${
  when === "armed" || when === "armed-past-term"
    ? `await guard.arm(engine.pid);
await engine.exited;
process.stdout.write("started\\n");`
    : when === "after-boot" || when === "after-disarm"
      ? `await guard.arm(engine.pid);
await engine.exited;
${when === "after-disarm" ? "guard.disarm();" : ""}
// Detached, so Node's own job, which ends with this process, is not what decides its fate.
require("node:child_process")
  .spawn(process.execPath, ${JSON.stringify(laterProcess)}, { stdio: ["pipe", "inherit", "ignore"], detached: true })
  .on("spawn", () => process.stdout.write("started\\n"));`
      : ""
}
setInterval(() => {}, 1 << 30);
`;

/**
 * Runs the stand-in mover, kills it outright once it reports, and waits for its pipe to close.
 * A process it started after first boot must say it outlived the mover.
 */
const runParent = (when: Death, env?: Record<string, string | undefined>) =>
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
        ...(env ? { env } : {}),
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
      const engine = await guard.spawnEngine(process.execPath, idle, {
        stdio: ["ignore", "ignore", "ignore"],
      });
      try {
        await guard.arm(engine.pid);
        // The answer has already arrived; asking again must not wait for another.
        await guard.arm(engine.pid);
      } finally {
        expect(await guard.terminate(30_000)).toBe(true);
      }
      guard.disarm();
      await guard.closed;
      expect(guard.ended()).toBe(false);
      const unused = await startParentGuard({ platform, systemRoot });
      unused.abandon();
      await unused.closed;
    }),
  );

  it.live("knows the engine's own id, and tells its exit from losing its launcher", () =>
    Effect.promise(async () => {
      const guard = await startParentGuard({ platform, systemRoot });
      const engine = await guard.spawnEngine(
        process.execPath,
        ["-e", "process.stdout.write(process.pid + '\\n'); setInterval(() => {}, 1 << 30)"],
        { stdio: ["ignore", "pipe", "ignore"] },
      );
      const output = engine.child.stdout!;
      const closed = new Promise((resolve) => output.on("end", resolve));
      const said = await new Promise<string>((resolve) =>
        output.once("data", (chunk) => resolve(String(chunk))),
      );
      expect(Number(said)).toBe(engine.pid);
      // On Windows the child is the engine's launcher, which leaves the engine running.
      engine.child.kill("SIGKILL");
      // Its own exit is seen only where the child is the engine itself.
      expect((await engine.exited) !== undefined).toBe(platform !== "win32");
      expect(await guard.terminate(30_000)).toBe(true);
      // Closes only once the engine, which holds the pipe too, has exited.
      await closed;
      guard.disarm();
    }),
  );

  it.live("rejects, starting nothing, when the engine cannot be started", () =>
    Effect.promise(async () => {
      const guard = await startParentGuard({ platform, systemRoot });
      await expect(
        guard.spawnEngine(process.execPath, idle, {
          cwd: NodePath.join(NodeOS.tmpdir(), "missing-folder-for-parent-guard-test"),
          stdio: ["ignore", "ignore", "ignore"],
        }),
      ).rejects.toThrow();
      guard.abandon();
    }),
  );

  it.live.runIf(platform === "win32")(
    "starts no engine when the guard is released or Windows refuses its launcher",
    () =>
      Effect.promise(async () => {
        const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "parent-guard-"));
        try {
          const marker = NodePath.join(dir, "engine-ran");
          const engine = ["-e", `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "")`];
          const released = await startParentGuard({ platform, systemRoot });
          released.abandon();
          await expect(
            released.spawnEngine(process.execPath, engine, {
              stdio: ["ignore", "ignore", "ignore"],
            }),
          ).rejects.toThrow("would not be under the move's control");
          const refusing = await startParentGuard({ platform, systemRoot, unassignable: true });
          // Rejects only once the launcher it created has exited.
          await expect(
            refusing.spawnEngine(process.execPath, engine, {
              stdio: ["ignore", "ignore", "ignore"],
            }),
          ).rejects.toThrow("would not put T3 Code under the move's control");
          refusing.abandon();
          expect(NodeFS.existsSync(marker)).toBe(false);
        } finally {
          NodeFS.rmSync(dir, { recursive: true, force: true });
        }
      }),
  );

  it.live("outlives a message the engine can no longer get, and exits only with the engine", () =>
    Effect.promise(async () => {
      const launcher = NodeChildProcess.spawn(
        process.execPath,
        ["-e", `(${engineLauncher.toString()})(require)`],
        { stdio: ["pipe", "pipe", "ignore", "ipc"] },
      );
      const reports: Array<Record<string, unknown>> = [];
      const reported = (key: string) =>
        new Promise<Record<string, unknown> | undefined>((resolve) => {
          const check = () => {
            const report = reports.find((entry) => key in entry);
            if (report) resolve(report);
          };
          launcher.on("message", check);
          launcher.once("exit", () => resolve(reports.find((entry) => key in entry)));
          check();
        });
      launcher.on("message", (message: { moveToT3Launcher: Record<string, unknown> }) =>
        reports.push(message.moveToT3Launcher),
      );
      const exited = new Promise((resolve) => launcher.once("exit", resolve));
      // The engine closes its channel at once, then runs until its input closes.
      launcher.send({
        command: process.execPath,
        args: [
          "-e",
          "process.once('disconnect', () => process.stdout.write('detached\\n')); process.disconnect(); process.stdin.on('end', () => process.exit(9)); process.stdin.resume()",
        ],
      });
      await new Promise((resolve) => launcher.stdout!.once("data", resolve));
      launcher.send({ type: "stop" });
      launcher.stdin!.end();
      expect(await exited).toBe(9);
      expect(await reported("exited")).toEqual({ exited: { code: 9, signal: null } });
    }),
  );

  it.live.skipIf(platform === "win32")(
    "keeps the engine's process group its own until it ends it from inside",
    () =>
      Effect.promise(async () => {
        const guard = await startParentGuard({ platform, systemRoot });
        const engine = await guard.spawnEngine(process.execPath, ["-e", ""], {
          stdio: ["ignore", "ignore", "ignore"],
        });
        await guard.arm(engine.pid);
        expect(await engine.exited).toEqual({ code: 0, signal: null });
        // The engine has exited, yet its group still has a member, so its id cannot pass on.
        expect(() => process.kill(-engine.pid, 0)).not.toThrow();
        using kill = vi.spyOn(process, "kill");
        expect(await guard.terminate(30_000)).toBe(true);
        // The group was ended from inside it: this process only asked whether it was gone.
        expect(kill.mock.calls.every(([, signal]) => signal === 0)).toBe(true);
        guard.disarm();
      }),
  );

  it.live.skipIf(platform === "win32")(
    "does not count a stop the supervisor never heard as confirmed",
    () =>
      Effect.promise(async () => {
        const guard = await startParentGuard({ platform, systemRoot });
        const engine = await guard.spawnEngine(process.execPath, ["-e", ""], {
          stdio: ["ignore", "ignore", "ignore"],
        });
        await guard.arm(engine.pid);
        await engine.exited;
        // The pipe to the supervisor breaks before the stop is asked for.
        ((engine.child.stdio as Array<unknown>)[4] as NodeStream.Writable).destroy();
        expect(await guard.terminate(30_000)).toBe(false);
        // The supervisor, its pipe closed, ends the group by itself.
        await guard.closed;
      }),
  );

  it.live.skipIf(platform === "win32")(
    "tells a process group gone only once no process of it is left",
    () =>
      Effect.promise(async () => {
        const member = NodeChildProcess.spawn(process.execPath, idle, {
          stdio: "ignore",
          detached: true,
        });
        const exited = new Promise((resolve) => member.once("exit", resolve));
        await new Promise((resolve) => member.once("spawn", resolve));
        expect(groupGone(member.pid!)).toBe(false);
        member.kill("SIGKILL");
        await exited;
        expect(groupGone(member.pid!)).toBe(true);
      }),
  );

  it.live.runIf(platform === "linux")(
    "does not take a process whose first thread has exited for gone",
    () =>
      Effect.promise(async () => {
        // Its first thread exits while another, once that is done, waits on its input.
        const member = NodeChildProcess.spawn(
          "python3",
          [
            "-c",
            [
              "import ctypes, threading, sys",
              "libc = ctypes.CDLL(None)",
              "first = threading.main_thread().ident",
              "def wait():",
              "    libc.pthread_join(ctypes.c_ulong(first), None)",
              "    sys.stdout.write('ready\\n'); sys.stdout.flush(); sys.stdin.read()",
              "threading.Thread(target=wait).start()",
              "libc.pthread_exit(None)",
            ].join("\n"),
          ],
          { stdio: ["pipe", "pipe", "inherit"], detached: true },
        );
        const exited = new Promise((resolve) => member.once("exit", resolve));
        await new Promise((resolve) => member.stdout.once("data", resolve));
        expect(groupGone(member.pid!)).toBe(false);
        member.stdin.end();
        await exited;
        expect(groupGone(member.pid!)).toBe(true);
      }),
  );

  it.live("starts no check once the deadline has passed, though it is told to after", () =>
    Effect.promise(async () => {
      let notify: (ready: boolean) => void = () => {};
      const ready = new Promise<boolean>((resolve) => {
        notify = resolve;
      });
      const check = vi.fn(() => true);
      expect(await confirmWithin(10, ready, check)).toBe(false);
      notify(true);
      // What it waits for settled first, so it has already had its turn.
      await ready;
      expect(check).not.toHaveBeenCalled();
    }),
  );

  it.live.skipIf(platform === "win32")(
    "ends the engine after the mover dies without running a program from its PATH",
    () =>
      Effect.gen(function* () {
        const shims = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "parent-guard-path-"));
        const ran = NodePath.join(shims, "ran");
        try {
          NodeFS.writeFileSync(NodePath.join(shims, "sleep"), `#!/bin/sh\n: > '${ran}'\n`, {
            mode: 0o755,
          });
          const environment = HostProcess.Environment.defaultValue();
          // The engine's child outlasts the first signal, so only the second, after the
          // pause between them, ends it.
          const output = yield* runParent("armed-past-term", {
            ...environment,
            PATH: `${shims}${NodePath.delimiter}${environment.PATH ?? ""}`,
          });
          expect(output).toBe("started\n");
          expect(NodeFS.existsSync(ran)).toBe(false);
        } finally {
          NodeFS.rmSync(shims, { recursive: true, force: true });
        }
      }),
  );
});
