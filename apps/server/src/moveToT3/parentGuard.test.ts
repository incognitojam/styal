// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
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
 * A stand-in mover whose stand-in engine shares the test's output pipe, starts a child that does
 * too, and runs until it is ended. The mover dies inside the call that creates the engine's
 * launcher, or once the engine has said it started. The pipe closes once every holder has exited.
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
        `["-e", 'require("node:child_process").spawn(process.execPath, ["-e", "${when === "armed-past-term" ? "process.on(\\'SIGTERM\\', () => {}); " : ""}setInterval(() => {}, 1 << 30)"], { stdio: ["ignore", "inherit", "ignore"], detached: process.platform === "win32" }).on("spawn", () => process.stdout.write("started\\\\n")); setInterval(() => {}, 1 << 30)']`
  },
  { stdio: ["ignore", "inherit", "ignore"] },
);
${
  when === "after-boot" || when === "after-disarm"
    ? `await engine.exited;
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

  it.live("stops the engine's whole tree when the mover is killed once it has started it", () =>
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

  it.live.runIf(platform === "win32")(
    "fails before any engine starts when the guard cannot run",
    () =>
      Effect.promise(async () => {
        const error = await startParentGuard({ platform, systemRoot, unavailable: true }).then(
          () => undefined,
          (cause: unknown) => cause,
        );
        expect(String(error)).toContain("guard process could not start");
      }),
  );

  it.live(
    "runs the desktop launcher and watcher as Node without passing Electron mode to stock",
    () =>
      Effect.promise(async () => {
        vi.stubEnv("ELECTRON_RUN_AS_NODE", "1");
        try {
          const guard = await startParentGuard({
            platform,
            systemRoot,
            launcher: [
              "-e",
              `if (process.env.ELECTRON_RUN_AS_NODE !== "1") process.exit(2); (${engineLauncher.toString()})(require)`,
            ],
          });
          const engine = await guard.spawnEngine(
            process.execPath,
            ["-e", "process.exit(process.env.ELECTRON_RUN_AS_NODE ? 3 : 0)"],
            { env: { SystemRoot: systemRoot }, stdio: ["ignore", "ignore", "ignore"] },
          );
          expect((await engine.exited)?.code).toBe(0);
          expect(await guard.terminate(30_000)).toBe(true);
          guard.disarm();
        } finally {
          vi.unstubAllEnvs();
        }
      }),
  );

  it.live("ends when disarmed or abandoned", () =>
    Effect.promise(async () => {
      const guard = await startParentGuard({ platform, systemRoot });
      await guard.spawnEngine(process.execPath, idle, { stdio: ["ignore", "ignore", "ignore"] });
      expect(await guard.terminate(30_000)).toBe(true);
      guard.disarm();
      await guard.closed;
      expect(guard.ended()).toBe(false);
      const unused = await startParentGuard({ platform, systemRoot });
      unused.abandon();
      await unused.closed;
    }),
  );

  it.live("ends an engine that never exits by itself, as soon as it is told to", () =>
    Effect.promise(async () => {
      const guard = await startParentGuard({ platform, systemRoot });
      const engine = await guard.spawnEngine(process.execPath, idle, {
        stdio: ["ignore", "pipe", "ignore"],
      });
      const output = engine.child.stdout!;
      const closed = new Promise((resolve) => output.on("end", resolve));
      output.resume();
      // Told at once, before the engine has had any chance to do anything.
      expect(await guard.terminate(30_000)).toBe(true);
      // Closes only once the engine, which holds the pipe too, has exited.
      await closed;
      guard.disarm();
    }),
  );

  it.live("knows the engine's own id, apart from the process that watches it", () =>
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
      expect(engine.pid).not.toBe(engine.child.pid);
      expect(await guard.terminate(30_000)).toBe(true);
      // Closes only once the engine, which holds the pipe too, has exited.
      await closed;
      guard.disarm();
    }),
  );

  it.live.runIf(platform === "win32")("tells the engine's exit from losing its launcher", () =>
    Effect.promise(async () => {
      const guard = await startParentGuard({ platform, systemRoot });
      const engine = await guard.spawnEngine(process.execPath, idle, {
        stdio: ["ignore", "pipe", "ignore"],
      });
      const output = engine.child.stdout!;
      const closed = new Promise((resolve) => output.on("end", resolve));
      output.resume();
      // The launcher goes, leaving the engine running in the job.
      engine.child.kill("SIGKILL");
      expect(await engine.exited).toBeUndefined();
      expect(await guard.terminate(30_000)).toBe(true);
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
    "starts no engine until its watcher is in place, and none if it never is",
    () =>
      Effect.promise(async () => {
        const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "parent-guard-"));
        try {
          const ran = NodePath.join(dir, "engine-ran");
          // The watcher, started with the launcher's own arguments, ends before saying it watches.
          const guard = await startParentGuard({
            platform,
            systemRoot,
            launcher: [
              "-e",
              `if (process.env.T3_MOVE_LAUNCHER_WATCH === "1") process.exit(0); (${engineLauncher.toString()})(require)`,
            ],
          });
          await expect(
            guard.spawnEngine(
              process.execPath,
              ["-e", `require("node:fs").writeFileSync(${JSON.stringify(ran)}, "")`],
              { stdio: ["ignore", "ignore", "ignore"] },
            ),
          ).rejects.toThrow("its watcher did not start");
          await guard.closed;
          expect(NodeFS.existsSync(ran)).toBe(false);
        } finally {
          NodeFS.rmSync(dir, { recursive: true, force: true });
        }
      }),
  );

  it.live.skipIf(platform === "win32")(
    "ends what it started when told to end, or loses the mover, the moment it is asked to start",
    () =>
      Effect.promise(async () => {
        // `end` right behind the request to start the engine.
        const told = await startParentGuard({ platform, systemRoot });
        const starting = told.spawnEngine(process.execPath, idle, {
          stdio: ["ignore", "ignore", "ignore"],
        });
        expect(await told.terminate(30_000)).toBe(true);
        // It never started the engine.
        await expect(starting).rejects.toThrow("it was stopped first");
        // The mover's channel closing at the same moment.
        const lost = await startParentGuard({ platform, systemRoot });
        const losing = lost.spawnEngine(process.execPath, idle, {
          stdio: ["ignore", "ignore", "ignore"],
        });
        lost.disarm();
        await expect(losing).rejects.toThrow();
        await lost.closed;
        expect(await lost.terminate(30_000)).toBe(true);
      }),
  );

  it.live.skipIf(platform === "win32")(
    "ends the engine and what it started when its launcher is killed while it runs",
    () =>
      Effect.promise(async () => {
        const guard = await startParentGuard({ platform, systemRoot });
        // The engine's child, in its group, runs until it is signalled.
        const engine = await guard.spawnEngine(
          process.execPath,
          [
            "-e",
            'require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1 << 30)"], { stdio: ["ignore", "inherit", "ignore"] }).on("spawn", () => process.stdout.write("child\\n")); setInterval(() => {}, 1 << 30)',
          ],
          { stdio: ["ignore", "pipe", "ignore"] },
        );
        const output = engine.child.stdout!;
        const closed = new Promise((resolve) => output.on("end", resolve));
        await new Promise((resolve) => output.once("data", resolve));
        output.resume();
        engine.child.kill("SIGKILL");
        // Closes only once the engine and its child, which hold the pipe too, have exited.
        await closed;
        expect(await guard.terminate(30_000)).toBe(true);
      }),
  );

  it.live.skipIf(platform === "win32")(
    "ends the group when its children's exits are never heard, once the deadline passes",
    () =>
      Effect.promise(async () => {
        // The launcher never hears its children exit, as if each were slow to go.
        const guard = await startParentGuard({
          platform,
          systemRoot,
          launcher: [
            "-e",
            `const childProcess = require("node:child_process");
const spawn = childProcess.spawn;
childProcess.spawn = (...args) => {
  const child = spawn(...args);
  const emit = child.emit.bind(child);
  child.emit = (event, ...rest) => (event === "exit" ? false : emit(event, ...rest));
  return child;
};
(${engineLauncher.toString()})(require)`,
          ],
        });
        // The engine's child, in its group, runs until the group is signalled.
        const engine = await guard.spawnEngine(
          process.execPath,
          [
            "-e",
            'require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1 << 30)"], { stdio: ["ignore", "inherit", "ignore"] }).on("spawn", () => process.stdout.write("child\\n")); setInterval(() => {}, 1 << 30)',
          ],
          { stdio: ["ignore", "pipe", "ignore"] },
        );
        const output = engine.child.stdout!;
        const closed = new Promise((resolve) => output.on("end", resolve));
        await new Promise((resolve) => output.once("data", resolve));
        output.resume();
        expect(await guard.terminate(30_000)).toBe(true);
        await closed;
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
        expect(await engine.exited).toEqual({ code: 0, signal: null });
        // The engine has exited, yet its group still has a member, so its id cannot pass on.
        expect(() => process.kill(-engine.child.pid!, 0)).not.toThrow();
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
        await engine.exited;
        // The pipe to the supervisor breaks before the stop is asked for.
        engine.child.disconnect();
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
        try {
          await new Promise((resolve) => member.stdout.once("data", resolve));
          expect(groupGone(member.pid!)).toBe(false);
        } finally {
          member.stdin.end();
          await exited;
        }
        expect(groupGone(member.pid!)).toBe(true);
      }),
  );

  it.live.runIf(platform === "linux")(
    "confirms a clean stop where nothing outside the move reaps its processes",
    () =>
      Effect.promise(async () => {
        const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "parent-guard-reaper-"));
        try {
          const script = NodePath.join(dir, "mover.mjs");
          const guardModule = NodeURL.pathToFileURL(
            NodePath.join(import.meta.dirname, "parentGuard.ts"),
          ).href;
          NodeFS.writeFileSync(
            script,
            `const { startParentGuard } = await import(${JSON.stringify(guardModule)});
const guard = await startParentGuard({ platform: process.platform, systemRoot: undefined });
const engine = await guard.spawnEngine(process.execPath, ["-e", "process.on('message', () => process.exit(130))"], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
engine.send({ type: "stop" });
await engine.exited;
process.stdout.write(String(await guard.terminate(5_000)));
process.exit(0);
`,
          );
          // The mover runs under a subreaper that never reaps what is orphaned to it, as some
          // containers' first process does.
          const reaper = NodeChildProcess.spawn(
            "python3",
            [
              "-c",
              "import ctypes, subprocess, sys; assert ctypes.CDLL(None).prctl(36, 1, 0, 0, 0) == 0; subprocess.run(sys.argv[1:])",
              process.execPath,
              script,
            ],
            { stdio: ["ignore", "pipe", "inherit"] },
          );
          let output = "";
          reaper.stdout.on("data", (chunk) => {
            output += String(chunk);
          });
          await new Promise((resolve) => reaper.once("exit", resolve));
          expect(output).toBe("true");
        } finally {
          NodeFS.rmSync(dir, { recursive: true, force: true });
        }
      }),
  );

  it.live("starts no check once the clock is past the deadline, though its timer has not run", () =>
    Effect.promise(async () => {
      const check = vi.fn(() => true);
      // The event loop stalled: the deadline has passed, but its timer has not fired yet.
      using _now = vi.spyOn(performance, "now").mockReturnValueOnce(0).mockReturnValue(60_001);
      expect(await confirmWithin(60_000, Promise.resolve(true), check)).toBe(false);
      expect(check).not.toHaveBeenCalled();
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
