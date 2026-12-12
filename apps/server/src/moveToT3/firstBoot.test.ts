// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as PlatformError from "effect/PlatformError";
import * as TestClock from "effect/testing/TestClock";
import { expect } from "vite-plus/test";

import { type GuardedEngine, type ParentGuard, startParentGuard } from "./parentGuard.ts";
import { MoveToT3Refusal } from "./refusal.ts";

import * as NodeServices from "../nodeServices.ts";
import {
  FIRST_BOOT_TIMING,
  type StockProbe,
  bootLogProblems,
  bootSettings,
  checkPrivatePath,
  engineEnvironment,
  historyDifferences,
  networkWarning,
  startGuardedEngine,
  stopEngine,
  superviseUntilReady,
  waitForStock,
  withBootSettings,
  writeFileAtomically,
} from "./firstBoot.ts";

const platform = HostProcess.Platform.defaultValue();

/** A stock engine whose state the test sets as its clock advances. */
const fakeStock = () => {
  const state = {
    started: false,
    settled: 0,
    pendingScripts: 0,
    outstanding: undefined as string | undefined,
  };
  const probe: StockProbe = {
    started: Effect.sync(() => ({ ready: state.started })),
    settlement: Effect.sync(() => ({
      settled: state.settled,
      pendingScripts: state.pendingScripts,
    })),
    outstanding: Effect.sync(() => state.outstanding),
  };
  return { state, probe };
};

const running = <A, E>(fiber: Fiber.Fiber<A, E>) => fiber.pollUnsafe() === undefined;

describe("waitForStock", () => {
  it.effect("waits for start, then for settlements to hold still across a full sweep", () =>
    Effect.gen(function* () {
      const { state, probe } = fakeStock();
      const fiber = yield* waitForStock(probe, FIRST_BOOT_TIMING).pipe(Effect.forkChild);

      yield* TestClock.adjust("3 minutes");
      expect(running(fiber)).toBe(true);
      state.started = true;
      state.settled = 1;
      // Settlements keep arriving and a script stays queued for a while after start.
      yield* TestClock.adjust("1 minute");
      state.settled = 5;
      state.pendingScripts = 1;
      yield* TestClock.adjust("1 minute");
      state.pendingScripts = 0;
      yield* TestClock.adjust("89 seconds");
      expect(running(fiber)).toBe(true);
      yield* TestClock.adjust("3 seconds");
      const exit = fiber.pollUnsafe();
      expect(exit !== undefined && Exit.isSuccess(exit)).toBe(true);
    }),
  );

  it.effect("refuses when stock does not start in time", () =>
    Effect.gen(function* () {
      const { probe } = fakeStock();
      const fiber = yield* waitForStock(probe, FIRST_BOOT_TIMING).pipe(
        Effect.flip,
        Effect.forkChild,
      );

      yield* TestClock.adjust("59 minutes");
      expect(running(fiber)).toBe(true);
      yield* TestClock.adjust("2 minutes");
      const error = yield* Fiber.join(fiber);
      expect(error).toMatchObject({ report: ["First boot: engine did not start in time"] });
    }),
  );

  it.effect("refuses naming the recovery check that never clears", () =>
    Effect.gen(function* () {
      const { state, probe } = fakeStock();
      state.started = true;
      state.outstanding = "runtime";
      const fiber = yield* waitForStock(probe, FIRST_BOOT_TIMING).pipe(
        Effect.flip,
        Effect.forkChild,
      );

      yield* TestClock.adjust("19 minutes");
      expect(running(fiber)).toBe(true);
      yield* TestClock.adjust("2 minutes");
      const error = yield* Fiber.join(fiber);
      expect(error).toMatchObject({ report: ["First boot: recovery check runtime outstanding"] });
    }),
  );

  it.effect("refuses when settlements never stop changing", () =>
    Effect.gen(function* () {
      const { state, probe } = fakeStock();
      state.started = true;
      const fiber = yield* waitForStock(probe, FIRST_BOOT_TIMING).pipe(
        Effect.flip,
        Effect.forkChild,
      );

      for (let minute = 0; minute < 21; minute++) {
        state.settled += 1;
        yield* TestClock.adjust("1 minute");
      }
      const error = yield* Fiber.join(fiber);
      expect(error).toMatchObject({ report: ["First boot: settlements did not stabilise"] });
    }),
  );
});

describe("bootSettings", () => {
  it("disables every provider stock would otherwise create, not only the configured ones", () => {
    const disabled = (ids: string[]) =>
      Object.fromEntries(ids.map((id) => [id, expect.objectContaining({ enabled: false })]));
    const defaults = [
      "codex",
      "claudeAgent",
      "cursor",
      "fx",
      "opencode",
      "antigravity",
      "kiro",
      "pi",
      "muse",
    ];
    expect(bootSettings({}).settings.providerInstances).toEqual(disabled(defaults));
    const custom = bootSettings({
      providerInstances: {
        "codex-work": {
          driver: "codex",
          config: { homePath: "/elsewhere", binaryPath: "/bin/codex" },
        },
      },
    }).settings.providerInstances;
    expect(custom).toEqual(disabled([...defaults, "codex-work"]));
    expect(custom).toMatchObject({ "codex-work": { driver: "codex", enabled: false } });
    expect(JSON.stringify(custom)).not.toContain("/elsewhere");
  });
});

describe("historyDifferences", () => {
  const history = (dir: string, name: string, threads: string[][], messages: string[][]) => {
    const path = NodePath.join(dir, name);
    const db = new NodeSqlite.DatabaseSync(path);
    db.exec(`CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY);
      CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, deleted_at TEXT);
      CREATE TABLE orchestration_v2_projection_messages (message_id TEXT PRIMARY KEY, thread_id TEXT);
      CREATE TABLE orchestration_v2_projection_turn_items (turn_item_id TEXT PRIMARY KEY, thread_id TEXT);
      INSERT INTO projection_projects VALUES ('p1');`);
    for (const [id, deletedAt] of threads)
      db.prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?)").run(
        id!,
        deletedAt ?? null,
      );
    for (const [id, thread] of messages)
      db.prepare("INSERT INTO orchestration_v2_projection_messages VALUES (?, ?)").run(
        id!,
        thread!,
      );
    db.close();
    return path;
  };

  it.effect(
    "finds a replaced row even when the counts match, and allows only deleted history to go",
    () =>
      Effect.gen(function* () {
        const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
        const threads = [["live"], ["gone", "2026-01-01T00:00:00.000Z"]];
        const snapshot = history(dir, "snapshot.sqlite", threads, [
          ["m1", "live"],
          ["m2", "gone"],
        ]);
        const pruned = history(dir, "pruned.sqlite", threads, [["m1", "live"]]);
        const replaced = history(dir, "replaced.sqlite", threads, [
          ["m3", "live"],
          ["m2", "gone"],
        ]);
        const swapped = history(
          dir,
          "swapped.sqlite",
          [["live"], ["other"]],
          [
            ["m1", "live"],
            ["m2", "gone"],
          ],
        );

        expect(historyDifferences(pruned, snapshot).problems).toEqual([]);
        expect(historyDifferences(replaced, snapshot).problems).toEqual([
          "orchestration_v2_projection_messages lost rows that were not deleted history",
          "orchestration_v2_projection_messages gained rows",
        ]);
        expect(historyDifferences(swapped, snapshot).problems).toEqual([
          "orchestration_v2_projection_threads lost rows that were not deleted history",
          "orchestration_v2_projection_threads gained rows",
        ]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("bootLogProblems", () => {
  it("names the pinned engine's diagnostics that make an unchanged settlement count meaningless", () => {
    expect(
      bootLogProblems("INFO Listening\nWARN automatic thread settlement sweep failed\n"),
    ).toEqual(["settlement sweep failed"]);
    expect(bootLogProblems("WARN Failed to read PATH from login shell /bin/zsh.")).toEqual([
      "PATH probe left the private shell",
    ]);
    expect(bootLogProblems("INFO V2 orchestration shutdown reconciliation completed")).toEqual([]);
  });
});

describe("withBootSettings", () => {
  it.effect(
    "restores the checked bytes and fails, never succeeds, when they cannot be restored",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped();
        const settingsPath = NodePath.join(dir, "settings.json");
        const staged = JSON.stringify({ providerInstances: { a: { driver: "codex" } } });
        NodeFS.writeFileSync(settingsPath, staged);

        const seen = yield* withBootSettings(settingsPath, () => fs.readFileString(settingsPath));
        expect(JSON.parse(seen).providerInstances.a).toEqual({ driver: "codex", enabled: false });
        expect(NodeFS.readFileSync(settingsPath, "utf8")).toBe(staged);

        // The boot settings go in by one rename; the restore is the second, which fails here.
        let renames = 0;
        const broken = FileSystem.make({
          ...fs,
          rename: (from, to) =>
            ++renames === 2
              ? Effect.fail(
                  PlatformError.systemError({
                    _tag: "PermissionDenied",
                    module: "FileSystem",
                    method: "rename",
                    pathOrDescriptor: to,
                  }),
                )
              : fs.rename(from, to),
        });
        const exit = yield* Effect.exit(
          withBootSettings(settingsPath, () => Effect.void).pipe(
            Effect.provideService(FileSystem.FileSystem, broken),
          ),
        );
        // A typed failure, so the move still writes its report; a defect would skip it.
        expect(
          Exit.isFailure(exit) && Cause.hasFails(exit.cause) && !Cause.hasDies(exit.cause),
        ).toBe(true);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("writeFileAtomically", () => {
  it.effect("never leaves a partly written file under the final name", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      const marker = NodePath.join(dir, "stage-complete.json");
      // A write that leaves half its bytes on disk and then fails, as a full disk does.
      const halfWrite = FileSystem.make({
        ...fs,
        writeFile: (path, content, options) =>
          fs.writeFile(path, content.slice(0, 5), options).pipe(
            Effect.andThen(
              Effect.fail(
                PlatformError.systemError({
                  _tag: "Unknown",
                  module: "FileSystem",
                  method: "writeFile",
                  pathOrDescriptor: path,
                }),
              ),
            ),
          ),
      });
      const exit = yield* Effect.exit(
        writeFileAtomically(marker, '{"engine":"0.1.14"}').pipe(
          Effect.provideService(FileSystem.FileSystem, halfWrite),
        ),
      );
      expect(Exit.isSuccess(exit)).toBe(false);
      expect(NodeFS.readdirSync(dir)).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("checkPrivatePath", () => {
  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "refuses unless the private shell answers with the private PATH",
    () =>
      Effect.gen(function* () {
        const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
        const shell = NodePath.join(dir, "login-shell");
        const env = { PATH: NodePath.join(dir, "bin"), SHELL: shell };
        NodeFS.writeFileSync(
          shell,
          `#!/bin/sh\nprintf '__T3CODE_ENV_PATH_START__\\n%s\\n__T3CODE_ENV_PATH_END__\\n' "$PATH"\n`,
          { mode: 0o700 },
        );
        expect(() => checkPrivatePath(env, "linux")).not.toThrow();
        // As on a noexec mount: stock would fall back to the person's own login shell.
        NodeFS.chmodSync(shell, 0o600);
        expect(() => checkPrivatePath(env, "linux")).toThrow("private shell");
        expect(() => checkPrivatePath({ ...env, PATH: `${dir}:/usr/bin` }, "linux")).toThrow(
          'path contains ":"',
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("superviseUntilReady", () => {
  const ready = Effect.sleep("1 minute").pipe(Effect.as("ready"));
  const settle = <A, E>(fiber: Fiber.Fiber<A, E>) =>
    Effect.gen(function* () {
      yield* TestClock.adjust("2 minutes");
      return fiber.pollUnsafe();
    });

  it.effect("fails when the guard ends before stock is ready, even once stock is ready", () =>
    Effect.gen(function* () {
      const fiber = yield* superviseUntilReady({
        ready,
        guardLost: Effect.void,
        engineExited: Effect.never,
        exitCode: () => null,
      }).pipe(Effect.forkChild);
      const exit = yield* settle(fiber);
      expect(exit !== undefined && Exit.isFailure(exit)).toBe(true);
      expect(String(exit)).toContain("guard process ended while T3 Code ran");
    }),
  );

  it.effect("fails when stock exits before it is ready", () =>
    Effect.gen(function* () {
      const fiber = yield* superviseUntilReady({
        ready,
        guardLost: Effect.never,
        engineExited: Effect.void,
        exitCode: () => 1,
      }).pipe(Effect.forkChild);
      const exit = yield* settle(fiber);
      expect(String(exit)).toContain("exited during first boot (code 1)");
    }),
  );

  it.effect("ends with the readiness failure while the guard and stock both still run", () =>
    Effect.gen(function* () {
      const fiber = yield* superviseUntilReady({
        ready: Effect.sleep("1 minute").pipe(
          Effect.andThen(Effect.fail("did not start in time" as const)),
        ),
        guardLost: Effect.never,
        engineExited: Effect.never,
        exitCode: () => null,
      }).pipe(Effect.forkChild);
      const exit = yield* settle(fiber);
      expect(exit !== undefined && Exit.isFailure(exit)).toBe(true);
      expect(String(exit)).toContain("did not start in time");
    }),
  );
});

describe("startGuardedEngine", () => {
  it.live("ends the guard when the engine cannot be started", () =>
    Effect.gen(function* () {
      const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      const logPath = NodePath.join(dir, "first-boot.log");
      // The log is opened exclusively, so an existing one fails the start after the guard runs.
      NodeFS.writeFileSync(logPath, "");
      let guard: ParentGuard | undefined;
      const exit = yield* Effect.exit(
        Effect.scoped(
          startGuardedEngine({
            platform,
            systemRoot: HostProcess.Environment.defaultValue().SystemRoot,
            executable: process.execPath,
            args: ["-e", "setInterval(() => {}, 1 << 30)"],
            cwd: dir,
            env: {},
            logPath,
            stopInput: { timing: FIRST_BOOT_TIMING, forced: true },
            state: { confirmed: true },
            startGuard: async () => {
              guard = await startParentGuard({ platform, systemRoot: undefined });
              return guard;
            },
          }),
        ),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      yield* Effect.promise(() => guard!.closed);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

/**
 * A folder an engine works in. Windows can hold a process's folders for a moment after its job
 * reports it gone, so its removal retries while they are busy.
 */
const engineFolder = Effect.acquireRelease(
  Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "first-boot-engine-"))),
  (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true, maxRetries: 10 })),
);

/** Whether `pid` names a process that has not exited. */
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/**
 * Stand-in Windows launchers that start the engine, write its id to the log, and then misbehave:
 * die or stall before reporting it, or report it and then pass on nothing more.
 */
const misbehavingLaunchers = {
  "dies before reporting": "",
  "stalls before reporting": "setInterval(() => {}, 1 << 30);",
  "never passes on the stop or reports the exit":
    "process.send({ moveToT3Launcher: { started: this.pid } }); setInterval(() => {}, 1 << 30);",
};
const launcherScript = (then: string) => [
  "-e",
  `process.once("message", (go) => require("node:child_process").spawn(go.command, go.args, { stdio: "ignore", detached: true }).on("spawn", function () { require("node:fs").writeSync(1, String(this.pid)); ${then || "process.exit(0);"} }));`,
];

describe("first boot on Windows when the launcher misbehaves", () => {
  for (const [behaviour, then] of Object.entries(misbehavingLaunchers))
    it.live.runIf(platform === "win32")(
      `ends the engine, and confirms it, when the launcher ${behaviour}`,
      () =>
        Effect.gen(function* () {
          const dir = yield* engineFolder;
          const logPath = NodePath.join(dir, "first-boot.log");
          const state = { confirmed: true };
          let stopped: string | undefined;
          yield* Effect.exit(
            Effect.scoped(
              Effect.andThen(
                startGuardedEngine({
                  platform,
                  systemRoot: HostProcess.Environment.defaultValue().SystemRoot,
                  executable: process.execPath,
                  args: ["-e", "setInterval(() => {}, 1 << 30)"],
                  cwd: dir,
                  env: {},
                  logPath,
                  stopInput: {
                    timing: { ...FIRST_BOOT_TIMING, stopWithin: Duration.millis(500) },
                    forced: false,
                  },
                  stop: (engine, guard, input) =>
                    stopEngine(engine, guard, input).pipe(
                      Effect.tap((outcome) =>
                        Effect.sync(() => {
                          stopped = outcome;
                        }),
                      ),
                    ),
                  state,
                  startGuard: () =>
                    startParentGuard({
                      platform,
                      systemRoot: HostProcess.Environment.defaultValue().SystemRoot,
                      launcher: launcherScript(then),
                      answerWithinMs: 500,
                    }),
                }),
                // A launcher that reported the start is stopped as first boot stops it.
                Effect.void,
              ),
            ),
          );
          // The guard ended the job and saw it empty before the scope closed.
          expect(stopped).toBe("ended");
          expect(state.confirmed).toBe(true);
          expect(alive(Number(NodeFS.readFileSync(logPath, "utf8")))).toBe(false);
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );
});

describe("startGuardedEngine's one stop", () => {
  it.live.each([
    {
      how: "is refused",
      failing: Effect.fail(new MoveToT3Refusal({ detail: "stop refused", report: [] })),
    },
    { how: "dies", failing: Effect.die(new Error("stop died")) },
  ])("keeps the boot-only state when the stop $how, and stops only once", ({ failing }) =>
    Effect.gen(function* () {
      const dir = yield* engineFolder;
      const state = { confirmed: true };
      let stops = 0;
      yield* Effect.exit(
        Effect.scoped(
          Effect.gen(function* () {
            const { stop } = yield* startGuardedEngine({
              platform,
              systemRoot: HostProcess.Environment.defaultValue().SystemRoot,
              executable: process.execPath,
              args: ["-e", "setInterval(() => {}, 1 << 30)"],
              cwd: dir,
              env: {},
              logPath: NodePath.join(dir, "first-boot.log"),
              stopInput: { timing: FIRST_BOOT_TIMING, forced: false },
              // Ends the engine, so nothing outlives the test, and then fails anyway.
              stop: (_engine, guard) =>
                Effect.suspend(() => {
                  stops += 1;
                  return Effect.andThen(
                    Effect.promise(() => guard.terminate(30_000)),
                    failing,
                  );
                }),
              state,
            });
            expect(state.confirmed).toBe(false);
            // The normal path stops it; closing the scope must not stop it again.
            yield* Effect.exit(stop);
          }),
        ),
      );
      expect(stops).toBe(1);
      expect(state.confirmed).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("startGuardedEngine's stop when its caller is interrupted", () => {
  it.live("goes on, and is the one the scope's release waits for", () =>
    Effect.gen(function* () {
      const dir = yield* engineFolder;
      const state = { confirmed: true };
      const requested = yield* Deferred.make<void>();
      const gate = yield* Deferred.make<void>();
      let stops = 0;
      const run = yield* Effect.forkChild(
        Effect.scoped(
          Effect.gen(function* () {
            const { stop } = yield* startGuardedEngine({
              platform,
              systemRoot: HostProcess.Environment.defaultValue().SystemRoot,
              executable: process.execPath,
              args: ["-e", "setInterval(() => {}, 1 << 30)"],
              cwd: dir,
              env: {},
              logPath: NodePath.join(dir, "first-boot.log"),
              stopInput: { timing: FIRST_BOOT_TIMING, forced: false },
              // Asked once, then held until the caller has been interrupted.
              stop: (_engine, guard) =>
                Effect.gen(function* () {
                  stops += 1;
                  yield* Deferred.succeed(requested, undefined);
                  yield* Deferred.await(gate);
                  if (!(yield* Effect.promise(() => guard.terminate(30_000))))
                    return yield* new MoveToT3Refusal({ detail: "not stopped", report: [] });
                  return "ended" as const;
                }),
              state,
            });
            yield* stop;
          }),
        ),
      );
      yield* Deferred.await(requested);
      const interrupting = yield* Effect.forkChild(Fiber.interrupt(run));
      yield* Deferred.succeed(gate, undefined);
      yield* Fiber.join(interrupting);
      expect(stops).toBe(1);
      expect(state.confirmed).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("stopEngine", () => {
  it.live("calls a stop an exit only when the engine itself exits as stock does when stopped", () =>
    Effect.gen(function* () {
      for (const [code, outcome] of [
        [130, "exited"],
        [0, "ended"],
        [17, "ended"],
      ] as const) {
        const guard = yield* Effect.promise(() =>
          startParentGuard({
            platform,
            systemRoot: HostProcess.Environment.defaultValue().SystemRoot,
          }),
        );
        const engine = yield* Effect.promise(() =>
          guard.spawnEngine(
            process.execPath,
            ["-e", `process.on("message", () => process.exit(${code}))`],
            { stdio: ["ignore", "ignore", "ignore", "ipc"] },
          ),
        );
        expect(yield* stopEngine(engine, guard, { timing: FIRST_BOOT_TIMING, forced: false })).toBe(
          outcome,
        );
        guard.disarm();
      }
    }),
  );

  it.live.skipIf(platform === "win32")(
    "takes an engine killed by a signal for ended, not for exiting as stock does",
    () =>
      Effect.gen(function* () {
        const guard = yield* Effect.promise(() =>
          startParentGuard({ platform, systemRoot: undefined }),
        );
        const engine = yield* Effect.promise(() =>
          guard.spawnEngine(
            process.execPath,
            ["-e", "process.on('message', () => process.kill(process.pid, 'SIGINT'))"],
            { stdio: ["ignore", "ignore", "ignore", "ipc"] },
          ),
        );
        expect(yield* stopEngine(engine, guard, { timing: FIRST_BOOT_TIMING, forced: false })).toBe(
          "ended",
        );
        expect(yield* Effect.promise(() => engine.exited)).toEqual({
          code: null,
          signal: "SIGINT",
        });
        guard.disarm();
      }),
  );

  it.live.skipIf(platform === "win32")(
    "counts the launcher lost during the stop as the guard lost",
    () =>
      Effect.gen(function* () {
        const guard = yield* Effect.promise(() =>
          startParentGuard({ platform, systemRoot: undefined }),
        );
        const engine = yield* Effect.promise(() =>
          guard.spawnEngine(process.execPath, ["-e", "setInterval(() => {}, 1 << 30)"], {
            stdio: ["ignore", "ignore", "ignore", "ipc"],
          }),
        );
        let asked: () => void = () => {};
        const requested = new Promise<void>((resolve) => {
          asked = resolve;
        });
        const watched: GuardedEngine = {
          ...engine,
          send: (message) => {
            engine.send(message);
            asked();
          },
        };
        const stopping = yield* Effect.forkChild(
          Effect.exit(stopEngine(watched, guard, { timing: FIRST_BOOT_TIMING, forced: false })),
        );
        yield* Effect.promise(() => requested);
        // The launcher goes right after the stop is asked for, before it says it is ending.
        engine.child.kill("SIGKILL");
        yield* Fiber.join(stopping);
        expect(guard.ended()).toBe(true);
      }),
  );

  it.live("names no process to end when the stop cannot be confirmed", () =>
    Effect.gen(function* () {
      const guard = yield* Effect.promise(() =>
        startParentGuard({
          platform,
          systemRoot: HostProcess.Environment.defaultValue().SystemRoot,
        }),
      );
      const engine = yield* Effect.promise(() =>
        guard.spawnEngine(
          process.execPath,
          ["-e", "process.on('message', () => process.exit(130))"],
          {
            stdio: ["ignore", "ignore", "ignore", "ipc"],
          },
        ),
      );
      // The engine exits when asked, so its id may already belong to another process.
      const unconfirmed: ParentGuard = { ...guard, terminate: () => Promise.resolve(false) };
      const refused = yield* Effect.flip(
        stopEngine(engine, unconfirmed, { timing: FIRST_BOOT_TIMING, forced: false }),
      );
      expect(refused.detail).toContain("could not be confirmed stopped");
      expect(refused.detail).not.toContain(String(engine.pid));
      expect(yield* Effect.promise(() => guard.terminate(30_000))).toBe(true);
      guard.disarm();
    }),
  );
});

describe("withBootSettings while stock may still run", () => {
  it.effect("keeps the boot-only settings and fails", () =>
    Effect.gen(function* () {
      const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      const settingsPath = NodePath.join(dir, "settings.json");
      NodeFS.writeFileSync(
        settingsPath,
        JSON.stringify({ providerInstances: { a: { driver: "codex" } } }),
      );
      const exit = yield* Effect.exit(
        withBootSettings(
          settingsPath,
          () => Effect.void,
          () => false,
        ),
      );
      expect(String(exit)).toContain("could not be confirmed stopped");
      expect(
        JSON.parse(NodeFS.readFileSync(settingsPath, "utf8")).providerInstances.a.enabled,
      ).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("networkWarning", () => {
  it("names each project on one line, says when it could not tell, and is quiet otherwise", () => {
    expect(networkWarning({ titles: [], complete: true })).toBeUndefined();
    expect(networkWarning({ titles: [], complete: false })).toContain(
      "could not tell which of your projects are on network drives",
    );
    expect(networkWarning({ titles: ["Team"], complete: false })).toContain(
      "could not tell whether your other projects are on network drives",
    );
    const warning = networkWarning({ titles: ["Team\nFake line\u001b[2J"], complete: true })!;
    expect(warning.split("\n")).toEqual([
      "1 project is on a network drive, as far as the system says:",
      "  Team\\u000aFake line\\u001b[2J",
      expect.stringContaining("It changes nothing in them"),
    ]);
  });
});

describe("engineEnvironment", () => {
  it("keeps Windows from looking for programs in a repository from the engine's start", () => {
    const env = engineEnvironment({
      platform: "win32",
      stageDir: "C:\\t3\\.styal-move\\attempt",
      tmpDir: "C:\\Temp\\styal-move-x",
      systemRoot: "C:\\Windows",
    });
    expect(env.NoDefaultCurrentDirectoryInExePath).toBe("1");
  });
});
