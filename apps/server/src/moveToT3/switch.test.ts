// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics globalJsonInEffect:off
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import * as NodeReadline from "node:readline";
import * as NodeSqlite from "node:sqlite";

import { describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestConsole from "effect/testing/TestConsole";
import { expect } from "vite-plus/test";

import { runMoveToT3 } from "../cli/moveToT3.ts";
import * as BootService from "../cloud/bootService.ts";
import * as NodeServices from "../nodeServices.ts";
import * as ProcessRunner from "../processRunner.ts";
import { STOCK_ENGINE_VERSION } from "./engine.ts";
import { STAGE_COMPLETE_FILE } from "./firstBoot.ts";
import { MOVE_FENCE_FILE, MOVED_MARKER_FILE } from "./marker.ts";
import { JOURNAL_FILE, type MoveStep, type OpenFileProbe, findOpeners } from "./switch.ts";

const STAGED_COUNTS = { projects: 1, threads: 2, messages: 3, turnItems: 4 };

const writeDb = (path: string, sql: string) => {
  const db = new NodeSqlite.DatabaseSync(path);
  db.exec(sql);
  db.close();
};
const threadsTable = (rows: number) =>
  `CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, deleted_at TEXT);` +
  Array.from(
    { length: rows },
    (_, i) => `INSERT INTO orchestration_v2_projection_threads VALUES ('t${i}', NULL);`,
  ).join("");

/** What first boot leaves: stock's ledger, history rows, a lock file, and the completion marker. */
const stageInto = (
  stageDir: string,
  marker: Record<string, unknown> | null = {
    engine: STOCK_ENGINE_VERSION,
    ledger: 130,
    counts: STAGED_COUNTS,
  },
) =>
  Effect.sync(() => {
    const userdata = NodePath.join(stageDir, "userdata");
    NodeFS.mkdirSync(userdata, { recursive: true });
    writeDb(
      NodePath.join(userdata, "statev2.sqlite"),
      `CREATE TABLE effect_sql_migrations (migration_id INTEGER PRIMARY KEY);
       INSERT INTO effect_sql_migrations VALUES (129), (130);
       CREATE TABLE projection_projects (project_id TEXT);
       INSERT INTO projection_projects VALUES ('p');
       ${threadsTable(2)}
       CREATE TABLE orchestration_v2_projection_messages (message_id TEXT);
       INSERT INTO orchestration_v2_projection_messages VALUES ('m1'), ('m2'), ('m3');
       CREATE TABLE orchestration_v2_projection_turn_items (turn_item_id TEXT);
       INSERT INTO orchestration_v2_projection_turn_items VALUES ('i1'), ('i2'), ('i3'), ('i4');`,
    );
    NodeFS.writeFileSync(NodePath.join(userdata, "server-owner.sqlite"), "");
    NodeFS.writeFileSync(NodePath.join(stageDir, "first-boot.log"), "log\n");
    if (marker)
      NodeFS.writeFileSync(NodePath.join(stageDir, STAGE_COMPLETE_FILE), JSON.stringify(marker));
  });

/** A stopped styal home and a T3 Code home with a worktree and, optionally, its own data. */
const makeHomes = Effect.fn("makeHomes")(function* (t3Threads?: number) {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "move-switch-" });
  const styalHome = NodePath.join(root, ".styal");
  const t3Home = NodePath.join(root, ".t3");
  const styalData = NodePath.join(styalHome, "userdata");
  NodeFS.mkdirSync(styalData, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(styalData, "server-owner.sqlite"), "");
  NodeFS.writeFileSync(NodePath.join(styalData, "statev2.sqlite"), "styal's database");
  NodeFS.mkdirSync(NodePath.join(styalHome, "worktrees", "repo"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(styalHome, "worktrees", "repo", "a.txt"), "styal worktree");
  NodeFS.mkdirSync(NodePath.join(t3Home, "worktrees", "repo"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(t3Home, "worktrees", "repo", "b.txt"), "T3 worktree");
  if (t3Threads !== undefined) {
    const userdata = NodePath.join(t3Home, "userdata");
    NodeFS.mkdirSync(userdata);
    writeDb(NodePath.join(userdata, "statev2.sqlite"), threadsTable(t3Threads));
    NodeFS.writeFileSync(NodePath.join(userdata, "server-owner.sqlite"), "");
    NodeFS.writeFileSync(NodePath.join(userdata, "settings.json"), "{}\n");
  }
  return { root, styalHome, t3Home, dest: NodePath.join(t3Home, "userdata") };
});
type Homes = Effect.Success<ReturnType<typeof makeHomes>>;

/**
 * Stock T3 Code starting in its own process, as v0.1.14's `openOwnershipLock` does: it creates
 * `userdata` and its lock file when missing, takes the lock, and writes by path when told to.
 * Delayed, it stops after opening the lock file, before taking the lock, until told to go on.
 */
const STAND_IN = `
const fs = require("node:fs"), path = require("node:path"), { DatabaseSync } = require("node:sqlite");
const dir = process.env.STAND_IN_USERDATA;
fs.mkdirSync(dir, { recursive: true });
const lockPath = path.join(dir, "server-owner.sqlite");
if (!fs.existsSync(lockPath)) fs.closeSync(fs.openSync(lockPath, "a"));
const lock = new DatabaseSync(lockPath);
const take = () => {
  try { lock.exec("PRAGMA busy_timeout = 250; BEGIN EXCLUSIVE;"); } catch { console.log("busy"); process.exit(78); }
  console.log("acquired");
};
if (process.env.STAND_IN_DELAYED) console.log("opened"); else take();
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  if (line === "go") return take();
  if (line !== "write") { lock.close(); process.exit(0); }
  fs.writeFileSync(path.join(dir, "written-by-t3.txt"), "T3 Code wrote this");
  console.log("written");
});`;
/** The stand-ins running now: the only processes the moves in these tests look at. */
const standIns = new Set<number>();
interface StandIn {
  readonly send: (line: "go" | "write" | "exit") => Promise<string | undefined>;
}
const startStandIn = (userdata: string, delayed = false) =>
  Effect.promise(
    () =>
      new Promise<StandIn>((resolve, reject) => {
        const child = NodeChildProcess.spawn(NodeProcess.execPath, ["-e", STAND_IN], {
          env: {
            ...NodeProcess.env,
            STAND_IN_USERDATA: userdata,
            ...(delayed ? { STAND_IN_DELAYED: "1" } : {}),
          },
          stdio: ["pipe", "pipe", "inherit"],
        });
        const waiting: Array<(line: string | undefined) => void> = [];
        NodeReadline.createInterface({ input: child.stdout }).on("line", (line) =>
          waiting.shift()?.(line),
        );
        if (child.pid !== undefined) standIns.add(child.pid);
        child.once("exit", () => {
          if (child.pid !== undefined) standIns.delete(child.pid);
          waiting.splice(0).forEach((wake) => wake(undefined));
        });
        const next = () => new Promise<string | undefined>((wake) => waiting.push(wake));
        const send: StandIn["send"] = (line) => {
          if (child.exitCode !== null) return Promise.resolve(undefined);
          const reply = next();
          child.stdin.write(`${line}\n`);
          return reply;
        };
        child.once("error", reject);
        void next().then((first) =>
          first === (delayed ? "opened" : "acquired")
            ? resolve({ send })
            : reject(new Error(`stand-in: ${first}`)),
        );
      }),
  );

/** Every file under `dir` by content, so two calls are equal only for byte-identical trees. */
const tree = (dir: string, ...skip: ReadonlyArray<string>): Record<string, string> =>
  Object.fromEntries(
    (NodeFS.readdirSync(dir, { recursive: true, withFileTypes: true }) as NodeFS.Dirent[])
      .map((entry) => {
        const full = NodePath.join(entry.parentPath, entry.name);
        const relative = NodePath.relative(dir, full).split(NodePath.sep).join("/");
        return [
          relative,
          entry.isDirectory()
            ? "dir"
            : // Reading a held lock file from this process would release the mover's lock on it.
              entry.name === "server-owner.sqlite"
              ? `lock ${NodeFS.statSync(full).size}`
              : entry.isSymbolicLink()
                ? `link ${NodeFS.readlinkSync(full)}`
                : NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(full)).digest("hex"),
        ] as const;
      })
      .filter(
        ([relative]) => !skip.some((path) => relative === path || relative.startsWith(`${path}/`)),
      )
      .toSorted(([a], [b]) => a.localeCompare(b)),
  );
/** The mover's locks in styal's data: empty, and left in place like stock's own lock. */
const LOCKS = [`userdata/${MOVE_FENCE_FILE}`, "userdata/move-to-t3.mover.lock"];
const MARKER = `userdata/${MOVED_MARKER_FILE}`;
const snapshot = (homes: Homes) => ({
  styal: tree(homes.styalHome, ...LOCKS),
  t3: tree(homes.t3Home, ".styal-move"),
});

const fakeService = (on = true) => {
  const state = { on, calls: [] as string[] };
  const layer = Layer.succeed(
    BootService.BootService,
    BootService.BootService.of({
      // A service that was off is modelled as none: the real one changes nothing for it.
      snapshot: Effect.sync(() => (state.on ? { enabled: true, running: true } : undefined)),
      suspend: () =>
        Effect.sync(() => {
          state.calls.push("suspend");
          state.on = false;
        }),
      resume: () =>
        Effect.sync(() => {
          state.calls.push("resume");
          state.on = true;
        }),
      status: Effect.die("unexpected status"),
      withStopped: () => Effect.die("unexpected withStopped"),
      restart: Effect.die("unexpected restart"),
      install: () => Effect.die("unexpected install"),
      uninstall: Effect.die("unexpected uninstall"),
    }),
  );
  return { state, layer };
};
type Service = ReturnType<typeof fakeService>;

/** Service managers answer as if stock T3 Code's service were absent, or installed and on. */
const fakeRunner = (t3ServiceOn: boolean) =>
  ProcessRunner.ProcessRunner.of({
    run: (input) => {
      const answer = (code: number, stdout = "") =>
        Effect.succeed({
          stdout,
          stderr: "",
          code: ChildProcessSpawner.ExitCode(code),
          timedOut: false,
          stdoutTruncated: false,
          stderrTruncated: false,
          stdoutInvalidUtf8: false,
          stderrInvalidUtf8: false,
        });
      if (input.args?.includes("show"))
        return answer(
          0,
          t3ServiceOn
            ? "LoadState=loaded\nActiveState=active\nUnitFileState=enabled\n"
            : "LoadState=not-found\nActiveState=inactive\nUnitFileState=\n",
        );
      if (t3ServiceOn) return answer(0, "active\n");
      // schtasks reports a task that is not registered with this HRESULT.
      return input.command === "schtasks" ? answer(0x80070002) : answer(3, "inactive\n");
    },
  });

const move = (
  homes: Homes,
  service: Service,
  options: {
    readonly undo?: boolean;
    readonly setAsideT3Data?: boolean;
    /** Stops the run after this step as a kill would: no rollback, only open files close. */
    readonly killAfter?: MoveStep;
    readonly stage?: (stageDir: string) => Effect.Effect<void>;
    readonly environment?: Record<string, string>;
    /** Runs at every step, after the kill check. */
    readonly onStep?: (step: MoveStep) => Effect.Effect<void> | void;
    readonly t3Home?: string;
    readonly t3ServiceOn?: boolean;
    readonly platform?: NodeJS.Platform;
    readonly openFiles?: OpenFileProbe;
  } = {},
) =>
  runMoveToT3({
    baseDir: Option.some(homes.styalHome),
    t3Home: Option.fromNullishOr(options.t3Home),
    undo: options.undo ?? false,
    setAsideT3Data: options.setAsideT3Data ?? false,
    prepare: () => Effect.succeed(options.stage ?? ((stageDir) => stageInto(stageDir))),
    // The real check, limited to the stand-ins: whatever else runs on this machine stays out.
    openFiles: options.openFiles ?? {
      lsof: "/usr/sbin/lsof",
      proc: "/proc",
      only: () => [...standIns],
    },
    step: (step) =>
      step === options.killAfter
        ? Effect.interrupt
        : Effect.suspend(() => {
            const hooked = options.onStep?.(step);
            return Effect.isEffect(hooked) ? hooked : Effect.void;
          }),
  }).pipe(
    Effect.provide(service.layer),
    Effect.provideService(ProcessRunner.ProcessRunner, fakeRunner(options.t3ServiceOn ?? false)),
    Effect.provideService(HostProcess.HomeDirectory, homes.root),
    Effect.provideService(
      HostProcess.Platform,
      options.platform ?? HostProcess.Platform.defaultValue(),
    ),
    Effect.provideService(HostProcess.Environment, options.environment ?? {}),
    Effect.exit,
  );

const failure = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "";
/** The latest attempt's staging folder; attempts are named by time. */
const stageDirOf = (homes: Homes) =>
  NodePath.join(
    homes.t3Home,
    ".styal-move",
    NodeFS.readdirSync(NodePath.join(homes.t3Home, ".styal-move"))
      .filter((name) => /^\d/.test(name))
      .toSorted()
      .at(-1)!,
  );
const journalOf = (homes: Homes) => {
  const path = NodePath.join(homes.styalHome, JOURNAL_FILE);
  return NodeFS.existsSync(path) ? JSON.parse(NodeFS.readFileSync(path, "utf8")) : undefined;
};
const marked = (homes: Homes) => NodeFS.existsSync(NodePath.join(homes.styalHome, MARKER));
/** The moved layout: the staged home is T3 Code's and styal refuses its own. */
const expectMoved = (homes: Homes, before: ReturnType<typeof snapshot>) => {
  const stageDir = stageDirOf(homes);
  expect(NodeFS.existsSync(NodePath.join(stageDir, "userdata"))).toBe(false);
  expect(NodeFS.existsSync(NodePath.join(homes.dest, "statev2.sqlite"))).toBe(true);
  expect(tree(homes.styalHome, MARKER, JOURNAL_FILE, ...LOCKS)).toEqual(before.styal);
  expect(marked(homes)).toBe(true);
  expect(journalOf(homes)?.phase).toBe("moved");
  // Everything else under the T3 Code home is untouched.
  const others = (files: Record<string, string>) =>
    Object.fromEntries(Object.entries(files).filter(([key]) => !key.startsWith("userdata")));
  expect(others(tree(homes.t3Home, ".styal-move"))).toEqual(others(before.t3));
};
const expectAsBefore = (homes: Homes, before: ReturnType<typeof snapshot>, service: Service) => {
  expect(snapshot(homes)).toEqual(before);
  expect(service.state.on).toBe(true);
};

describe("runMoveToT3", () => {
  it.effect(
    "swaps only T3 Code's userdata, and undo after T3 Code ran puts both homes back byte for byte",
    () =>
      Effect.gen(function* () {
        const homes = yield* makeHomes(0);
        const service = fakeService();
        const before = snapshot(homes);
        const original = tree(homes.dest);

        expect(failure(yield* move(homes, service))).toBe("");
        expectMoved(homes, before);
        const setAside = NodeFS.readdirSync(homes.t3Home).find((name) =>
          name.startsWith("userdata.before-styal-move-"),
        )!;
        expect(tree(NodePath.join(homes.t3Home, setAside))).toEqual(original);
        expect(service.state).toEqual({ on: false, calls: ["suspend"] });
        // A second move is refused rather than restaged.
        expect(failure(yield* move(homes, service))).toContain("already moved");

        // T3 Code runs for a while on the moved data.
        writeDb(
          NodePath.join(homes.dest, "statev2.sqlite"),
          "INSERT INTO orchestration_v2_projection_threads VALUES ('new in T3', NULL)",
        );
        NodeFS.writeFileSync(NodePath.join(homes.dest, "new-in-t3.txt"), "kept");

        expect(failure(yield* move(homes, service, { undo: true }))).toBe("");
        expectAsBefore(homes, before, service);
        expect(service.state.calls).toEqual(["suspend", "resume"]);
        const keptIn = NodePath.join(stageDirOf(homes), "userdata");
        expect(NodeFS.readFileSync(NodePath.join(keptIn, "new-in-t3.txt"), "utf8")).toBe("kept");
        const kept = new NodeSqlite.DatabaseSync(NodePath.join(keptIn, "statev2.sqlite"));
        expect(
          kept
            .prepare("SELECT thread_id FROM orchestration_v2_projection_threads")
            .all()
            .map((row) => row.thread_id),
        ).toContain("new in T3");
        kept.close();
        expect(failure(yield* move(homes, service, { undo: true }))).toContain("Nothing to undo");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("moves into a T3 Code home without data and leaves a service that was off alone", () =>
    Effect.gen(function* () {
      const homes = yield* makeHomes();
      const service = fakeService(false);
      const before = snapshot(homes);
      expect(failure(yield* move(homes, service))).toBe("");
      expectMoved(homes, before);
      expect(journalOf(homes)?.folders.original).toBeNull();
      expect(failure(yield* move(homes, service, { undo: true }))).toBe("");
      expect(snapshot(homes)).toEqual(before);
      expect(service.state).toEqual({ on: false, calls: [] });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("sets T3 Code's own threads aside only when told to, and says how many", () =>
    Effect.gen(function* () {
      const homes = yield* makeHomes(3);
      const service = fakeService();
      const before = snapshot(homes);

      expect(failure(yield* move(homes, service))).toContain("already has 3 threads");
      expectAsBefore(homes, before, service);
      expect(service.state.calls).toEqual([]);

      expect(failure(yield* move(homes, service, { setAsideT3Data: true }))).toBe("");
      expectMoved(homes, before);
      expect((yield* TestConsole.logLines).join("\n")).toContain("earlier data (3 threads)");
      expect(failure(yield* move(homes, service, { undo: true }))).toBe("");
      expectAsBefore(homes, before, service);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses while T3 Code runs on the destination, before the move and before undo", () =>
    Effect.gen(function* () {
      const homes = yield* makeHomes(0);
      const service = fakeService();
      const before = snapshot(homes);
      const runT3 = () => {
        const lock = new NodeSqlite.DatabaseSync(NodePath.join(homes.dest, "server-owner.sqlite"));
        lock.exec("BEGIN EXCLUSIVE");
        return lock;
      };

      const running = runT3();
      expect(failure(yield* move(homes, service))).toContain("T3 Code is running");
      running.close();
      expectAsBefore(homes, before, service);
      expect(service.state.calls).toEqual([]);

      expect(failure(yield* move(homes, service))).toBe("");
      const movedRunning = runT3();
      expect(failure(yield* move(homes, service, { undo: true }))).toContain("T3 Code is running");
      movedRunning.close();
      expectMoved(homes, before);

      expect(failure(yield* move(homes, service, { undo: true }))).toBe("");
      expectAsBefore(homes, before, service);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    ["without a completion marker", null, "has no stage-complete.json"],
    [
      "whose database no longer matches its marker",
      { engine: STOCK_ENGINE_VERSION, ledger: 130, counts: { ...STAGED_COUNTS, threads: 9 } },
      "changed after it was checked",
    ],
    [
      "checked with another engine",
      { engine: "0.1.13", ledger: 130, counts: STAGED_COUNTS },
      "checked with T3 Code 0.1.13",
    ],
  ] as const)(
    "switches nothing from a staging folder %s and turns styal back on",
    ([, marker, reason]) =>
      Effect.gen(function* () {
        const homes = yield* makeHomes(0);
        const service = fakeService();
        const before = snapshot(homes);
        const exit = yield* move(homes, service, {
          stage: (stageDir) => stageInto(stageDir, marker),
        });
        expect(failure(exit)).toContain(reason);
        expectAsBefore(homes, before, service);
        expect(service.state.calls).toEqual(["suspend", "resume"]);
        // Kept for diagnosis.
        expect(NodeFS.existsSync(NodePath.join(stageDirOf(homes), "userdata"))).toBe(true);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses while a styal update is on trial, which could restore its backup", () =>
    Effect.gen(function* () {
      const homes = yield* makeHomes(0);
      const service = fakeService();
      NodeFS.mkdirSync(NodePath.join(homes.styalHome, "runtime"));
      NodeFS.writeFileSync(
        NodePath.join(homes.styalHome, "runtime", "service-state.json"),
        JSON.stringify({ activeVersion: "1.0.0", update: { status: "pending" } }),
      );
      const before = snapshot(homes);
      expect(failure(yield* move(homes, service))).toContain("puts back an older copy");
      expectAsBefore(homes, before, service);
      expect(service.state.calls).toEqual([]);
      expect(NodeFS.readdirSync(NodePath.join(homes.t3Home, ".styal-move"))).toEqual([
        "mover.lock",
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.each([{ T3CODE_THREAD_ID: "thread" }, { T3_BOOT_SERVICE_UNIT: "styal.service" }])(
    "refuses to run under styal itself, which it would stop: %o",
    (environment) =>
      Effect.gen(function* () {
        const homes = yield* makeHomes(0);
        const service = fakeService();
        const before = snapshot(homes);
        expect(failure(yield* move(homes, service, { environment }))).toContain(
          "not from a styal thread",
        );
        expectAsBefore(homes, before, service);
        expect(service.state.calls).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  const forward: ReadonlyArray<readonly [MoveStep, "rolled back" | "finished"]> = [
    ["journal-written", "rolled back"],
    ["service-suspended", "rolled back"],
    ["staged", "rolled back"],
    ["marker-written", "rolled back"],
    // Nothing is renamed yet, and T3 Code may have run on its data since: rolled back.
    ["switch-journaled", "rolled back"],
    ["set-aside", "finished"],
    ["moved-in", "finished"],
  ];
  it.effect.each(forward)(
    "a move killed after %s is %s by the next run, and undone by --undo",
    ([killAfter, outcome]) =>
      Effect.gen(function* () {
        for (const recovery of ["next run", "undo"] as const) {
          const homes = yield* makeHomes(1);
          const service = fakeService();
          const before = snapshot(homes);
          const killed = yield* move(homes, service, { setAsideT3Data: true, killAfter });
          expect(Exit.isFailure(killed) && Cause.hasInterruptsOnly(killed.cause)).toBe(true);
          expect(journalOf(homes)).toBeDefined();
          // From the mark on, styal will not open its home until the move is settled.
          expect(marked(homes)).toBe(
            ["marker-written", "switch-journaled", "set-aside", "moved-in"].includes(killAfter),
          );

          if (recovery === "undo") {
            expect(failure(yield* move(homes, service, { undo: true }))).toBe("");
            expectAsBefore(homes, before, service);
            continue;
          }
          expect(failure(yield* move(homes, service, { setAsideT3Data: true }))).toBe("");
          if (outcome === "rolled back") {
            expectAsBefore(homes, before, service);
            expect(journalOf(homes)).toBeUndefined();
            continue;
          }
          expectMoved(homes, before);
          expect(service.state.on).toBe(false);
          expect(failure(yield* move(homes, service, { undo: true }))).toBe("");
          expectAsBefore(homes, before, service);
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    "undo-journaled",
    "moved-out",
    "set-aside-returned",
    "marker-removed",
    "service-resumed",
  ] as const)("an undo killed after %s is finished by the next run of either kind", (killAfter) =>
    Effect.gen(function* () {
      for (const undo of [true, false]) {
        const homes = yield* makeHomes(1);
        const service = fakeService();
        const before = snapshot(homes);
        expect(failure(yield* move(homes, service, { setAsideT3Data: true }))).toBe("");
        const killed = yield* move(homes, service, { undo: true, killAfter });
        expect(Exit.isFailure(killed) && Cause.hasInterruptsOnly(killed.cause)).toBe(true);
        expect(journalOf(homes)?.phase).toBe("undoing");
        expect(failure(yield* move(homes, service, { undo }))).toBe("");
        expectAsBefore(homes, before, service);
        expect(journalOf(homes)).toBeUndefined();
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("rolls back, keeping it, a userdata T3 Code created and left between the renames", () =>
    Effect.gen(function* () {
      for (const undo of [false, true]) {
        const homes = yield* makeHomes(1);
        const service = fakeService();
        const before = snapshot(homes);
        yield* move(homes, service, { setAsideT3Data: true, killAfter: "set-aside" });
        // T3 Code started in the gap, created a fresh home, and quit.
        NodeFS.mkdirSync(homes.dest);
        NodeFS.writeFileSync(NodePath.join(homes.dest, "fresh.txt"), "T3 Code started here");
        expect(failure(yield* move(homes, service, { undo, setAsideT3Data: true }))).toBe("");
        const appeared = NodeFS.readdirSync(homes.t3Home).find((name) =>
          name.startsWith("userdata.appeared-during-styal-move-"),
        )!;
        expect(
          NodeFS.readFileSync(NodePath.join(homes.t3Home, appeared, "fresh.txt"), "utf8"),
        ).toBe("T3 Code started here");
        expect(tree(homes.styalHome, ...LOCKS)).toEqual(before.styal);
        expect(tree(homes.t3Home, ".styal-move", appeared)).toEqual(before.t3);
        expect(journalOf(homes)).toBeUndefined();
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("changes nothing when the folders match no layout the move leaves", () =>
    Effect.gen(function* () {
      const homes = yield* makeHomes(1);
      const service = fakeService();
      yield* move(homes, service, { setAsideT3Data: true, killAfter: "set-aside" });
      // The staged data went somewhere the move did not put it.
      NodeFS.renameSync(
        NodePath.join(stageDirOf(homes), "userdata"),
        NodePath.join(stageDirOf(homes), "elsewhere"),
      );
      const found = snapshot(homes);
      const journal = journalOf(homes);
      for (const undo of [false, true]) {
        expect(failure(yield* move(homes, service, { undo, setAsideT3Data: true }))).toContain(
          "rather than guess",
        );
        expect(snapshot(homes)).toEqual(found);
        expect(journalOf(homes)).toEqual(journal);
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live.each(["move", "undo"] as const)(
    "a T3 Code started in its own process between the renames of a %s never writes into the data the switch publishes",
    (direction) =>
      Effect.gen(function* () {
        const homes = yield* makeHomes(1);
        const service = fakeService();
        const before = snapshot(homes);
        const original = tree(homes.dest);
        if (direction === "undo")
          expect(failure(yield* move(homes, service, { setAsideT3Data: true }))).toBe("");
        let standIn: StandIn | undefined;
        yield* Effect.addFinalizer(() => Effect.promise(async () => void standIn?.send("exit")));
        let staged: Record<string, string> = {};
        const stagedPath = () => NodePath.join(stageDirOf(homes), "userdata");
        const setAsidePath = () =>
          NodePath.join(
            homes.t3Home,
            NodeFS.readdirSync(homes.t3Home).find((name) =>
              name.startsWith("userdata.before-styal-move-"),
            )!,
          );
        const exit = yield* move(homes, service, {
          undo: direction === "undo",
          setAsideT3Data: true,
          onStep: (step) =>
            step === (direction === "move" ? "set-aside" : "moved-out")
              ? Effect.gen(function* () {
                  staged = tree(stagedPath());
                  standIn = yield* startStandIn(homes.dest);
                })
              : undefined,
        });
        expect(standIn).toBeDefined();
        expect(failure(exit)).toContain(
          direction === "move" ? "T3 Code started" : "T3 Code is running",
        );
        // Its next write by path stays in the home it started, never in either home's data.
        expect(yield* Effect.promise(() => standIn!.send("write"))).toBe("written");
        expect(tree(stagedPath())).toEqual(staged);
        expect(tree(setAsidePath())).toEqual(original);
        expect(marked(homes)).toBe(true);

        yield* Effect.promise(() => standIn!.send("exit"));
        expect(failure(yield* move(homes, service, { undo: direction === "undo" }))).toBe("");
        const appeared = NodeFS.readdirSync(homes.t3Home).find((name) =>
          name.startsWith("userdata.appeared-during-styal-move-"),
        )!;
        expect(
          NodeFS.readFileSync(NodePath.join(homes.t3Home, appeared, "written-by-t3.txt"), "utf8"),
        ).toBe("T3 Code wrote this");
        expect(tree(homes.styalHome, ...LOCKS)).toEqual(before.styal);
        expect(tree(homes.t3Home, ".styal-move", appeared)).toEqual(before.t3);
        expect(service.state.on).toBe(true);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live.each(["move", "undo"] as const)(
    "a T3 Code that opened its lock file before the %s, and takes the lock after, writes only into its own data",
    (direction) =>
      Effect.gen(function* () {
        const homes = yield* makeHomes(1);
        const service = fakeService();
        const before = snapshot(homes);
        if (direction === "undo")
          expect(failure(yield* move(homes, service, { setAsideT3Data: true }))).toBe("");
        const opened = tree(homes.dest);
        // Stock opens its lock file by path, then is held up before it takes the lock.
        const standIn = yield* startStandIn(homes.dest, true);
        yield* Effect.addFinalizer(() => Effect.promise(async () => void standIn.send("exit")));
        const exit = yield* move(homes, service, {
          undo: direction === "undo",
          setAsideT3Data: true,
        });
        expect(failure(exit)).not.toBe("");
        // The data the stand-in opened is back at T3 Code's userdata, so its lock is that data's.
        expect(tree(homes.dest)).toEqual(opened);
        expect(yield* Effect.promise(() => standIn.send("go"))).toBe("acquired");
        expect(yield* Effect.promise(() => standIn.send("write"))).toBe("written");
        expect(NodeFS.existsSync(NodePath.join(homes.dest, "written-by-t3.txt"))).toBe(true);
        yield* Effect.promise(() => standIn.send("exit"));
        NodeFS.rmSync(NodePath.join(homes.dest, "written-by-t3.txt"));

        const again = yield* move(homes, service, {
          undo: direction === "undo",
          setAsideT3Data: true,
        });
        expect(failure(again)).toBe("");
        if (direction === "undo") expectAsBefore(homes, before, service);
        else expectMoved(homes, before);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live.each(["move", "undo"] as const)(
    "a T3 Code that creates userdata between the renames of a %s and opens its lock is left there, apart from the person's data",
    (direction) =>
      Effect.gen(function* () {
        const homes = yield* makeHomes(1);
        const service = fakeService();
        const before = snapshot(homes);
        const original = tree(homes.dest);
        if (direction === "undo")
          expect(failure(yield* move(homes, service, { setAsideT3Data: true }))).toBe("");
        const setAside = () =>
          NodePath.join(
            homes.t3Home,
            `userdata.before-styal-move-${NodePath.basename(stageDirOf(homes))}`,
          );
        let standIn: StandIn | undefined;
        yield* Effect.addFinalizer(() => Effect.promise(async () => void standIn?.send("exit")));
        // It opens its lock file in the folder it created, then is held up before locking it.
        const exit = yield* move(homes, service, {
          undo: direction === "undo",
          setAsideT3Data: true,
          onStep: (step) =>
            step === (direction === "move" ? "set-aside" : "moved-out")
              ? Effect.map(startStandIn(homes.dest, true), (started) => {
                  standIn = started;
                })
              : undefined,
        });
        expect(failure(exit)).not.toBe("");
        // Nothing renamed the folder it opened, and the person's data stays set aside.
        expect(tree(setAside())).toEqual(original);
        expect(yield* Effect.promise(() => standIn!.send("go"))).toBe("acquired");
        expect(yield* Effect.promise(() => standIn!.send("write"))).toBe("written");
        expect(tree(setAside())).toEqual(original);
        expect(NodeFS.existsSync(NodePath.join(homes.dest, "written-by-t3.txt"))).toBe(true);
        yield* Effect.promise(() => standIn!.send("exit"));

        // Once T3 Code has quit, undo finishes and keeps what it wrote.
        expect(failure(yield* move(homes, service, { undo: true }))).toBe("");
        const appeared = NodeFS.readdirSync(homes.t3Home).find((name) =>
          name.startsWith("userdata.appeared-during-styal-move-"),
        )!;
        expect(NodeFS.existsSync(NodePath.join(homes.t3Home, appeared, "written-by-t3.txt"))).toBe(
          true,
        );
        expect(tree(homes.styalHome, ...LOCKS)).toEqual(before.styal);
        expect(tree(homes.t3Home, ".styal-move", appeared)).toEqual(before.t3);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  const killedBetweenRenames = (direction: "move" | "undo") =>
    Effect.gen(function* () {
      const homes = yield* makeHomes(1);
      const service = fakeService();
      if (direction === "undo")
        expect(failure(yield* move(homes, service, { setAsideT3Data: true }))).toBe("");
      const opened = tree(homes.dest);
      const standIn = yield* startStandIn(homes.dest, true);
      yield* Effect.addFinalizer(() => Effect.promise(async () => void standIn.send("exit")));
      const killed = yield* move(homes, service, {
        undo: direction === "undo",
        setAsideT3Data: true,
        killAfter: direction === "move" ? "set-aside" : "moved-out",
      });
      expect(Exit.isFailure(killed) && Cause.hasInterruptsOnly(killed.cause)).toBe(true);
      // Recovery finds the folder it opened held, puts it back and refuses.
      const recovered = yield* move(homes, service, {
        undo: direction === "undo",
        setAsideT3Data: true,
      });
      expect(failure(recovered)).toContain("has a file open");
      expect(tree(homes.dest)).toEqual(opened);
      expect(yield* Effect.promise(() => standIn.send("go"))).toBe("acquired");
      expect(yield* Effect.promise(() => standIn.send("write"))).toBe("written");
      expect(NodeFS.existsSync(NodePath.join(homes.dest, "written-by-t3.txt"))).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
  // Windows has no window between the renames here: the open lock file stops the first rename.
  for (const direction of ["move", "undo"] as const)
    it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
      `a ${direction} killed between its renames leaves a T3 Code that opened its lock file before writing only into its own data`,
      () => killedBetweenRenames(direction),
    );

  it.effect("counts T3 Code's threads in the data it actually set aside, before switching in", () =>
    Effect.gen(function* () {
      const homes = yield* makeHomes(0);
      const service = fakeService();
      const before = snapshot(homes);
      const setAside = () =>
        NodePath.join(
          homes.t3Home,
          `userdata.before-styal-move-${NodePath.basename(stageDirOf(homes))}`,
        );
      // On Windows nothing holds T3 Code's lock: a thread committed just before the rename.
      const exit = yield* move(homes, service, {
        platform: "win32",
        onStep: (step) => {
          if (step === "set-aside")
            writeDb(
              NodePath.join(setAside(), "statev2.sqlite"),
              "INSERT INTO orchestration_v2_projection_threads VALUES ('just before', NULL)",
            );
        },
      });
      expect(failure(exit)).toContain("already has 1 thread");
      // Put back where it was, with that thread.
      expect(NodeFS.existsSync(NodePath.join(homes.dest, "statev2.sqlite"))).toBe(true);
      expect(NodeFS.existsSync(setAside())).toBe(false);
      expect(tree(homes.styalHome, ...LOCKS)).toEqual(before.styal);
      expect(journalOf(homes)).toBeUndefined();
      expect(service.state.on).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  /** A second styal home whose userdata links to the first one's, moving to its own T3 home. */
  const linkedHome = (homes: Homes) => {
    const other = {
      ...homes,
      styalHome: NodePath.join(homes.root, ".styal-other"),
      t3Home: NodePath.join(homes.root, ".t3-other"),
      dest: NodePath.join(homes.root, ".t3-other", "userdata"),
    };
    NodeFS.mkdirSync(other.styalHome);
    NodeFS.symlinkSync(
      NodePath.join(homes.styalHome, "userdata"),
      NodePath.join(other.styalHome, "userdata"),
    );
    return other;
  };

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "lets only one move of the same data run, from whichever styal home linked to it",
    () =>
      Effect.gen(function* () {
        const homes = yield* makeHomes(0);
        const service = fakeService();
        const other = linkedHome(homes);
        const otherService = fakeService();
        let otherMoved = "not run";
        // This move pauses with its service off while the other home tries to move the same data.
        const exit = yield* move(homes, service, {
          onStep: (step) =>
            step === "service-suspended"
              ? move(other, otherService, { t3Home: other.t3Home }).pipe(
                  Effect.map((done) => {
                    otherMoved = failure(done);
                  }),
                  Effect.scoped,
                  Effect.provide(NodeServices.layer),
                )
              : undefined,
        });
        expect(otherMoved).toContain("Another `styal move-to-t3` is moving the data");
        expect(otherService.state).toEqual({ on: true, calls: [] });
        expect(failure(exit)).toBe("");
        expect(journalOf(homes)?.phase).toBe("moved");
        expect(journalOf(other)).toBeUndefined();
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "keeps its service off, and its journal, until another linked home's move of the same data is undone",
    () =>
      Effect.gen(function* () {
        const homes = yield* makeHomes(0);
        const service = fakeService();
        yield* move(homes, service, { killAfter: "service-suspended" });
        const other = linkedHome(homes);
        expect(failure(yield* move(other, fakeService(), { t3Home: other.t3Home }))).toBe("");
        // Styal must not start on data now moved, and must not forget how its service was.
        expect(failure(yield* move(homes, service))).toContain("stays off");
        expect(service.state).toEqual({ on: false, calls: ["suspend"] });
        expect(journalOf(homes)?.phase).toBe("stopping");
        expect(
          failure(yield* move(other, fakeService(), { undo: true, t3Home: other.t3Home })),
        ).toBe("");
        expect(failure(yield* move(homes, service))).toBe("");
        expect(service.state).toEqual({ on: true, calls: ["suspend", "resume"] });
        expect(journalOf(homes)).toBeUndefined();
        expect(marked(homes)).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  /** Undo kills itself right after keeping a userdata T3 Code created in the gap. */
  const keptThenKilled = (homes: Homes, service: Service) =>
    move(homes, service, {
      undo: true,
      onStep: (step) => {
        if (step === "moved-out") {
          NodeFS.mkdirSync(homes.dest);
          NodeFS.writeFileSync(NodePath.join(homes.dest, "fresh.txt"), "T3 Code started here");
        }
      },
      killAfter: "intruder-kept",
    });
  const keptFolder = (homes: Homes) =>
    NodePath.join(
      homes.t3Home,
      NodeFS.readdirSync(homes.t3Home).find((name) =>
        name.startsWith("userdata.appeared-during-styal-move-"),
      )!,
    );

  it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "refuses, keeping its journal, when a folder it kept aside is missing or replaced",
    () =>
      Effect.gen(function* () {
        const homes = yield* makeHomes(1);
        const service = fakeService();
        expect(failure(yield* move(homes, service, { setAsideT3Data: true }))).toBe("");
        yield* keptThenKilled(homes, service);
        const kept = keptFolder(homes);
        // A program holds the kept folder; while the move is stopped it is moved and replaced.
        const standIn = yield* startStandIn(kept, true);
        yield* Effect.addFinalizer(() => Effect.promise(async () => void standIn.send("exit")));
        NodeFS.renameSync(kept, NodePath.join(homes.root, "moved-away"));
        NodeFS.mkdirSync(kept);
        const journal = journalOf(homes);
        expect(failure(yield* move(homes, service, { undo: true }))).toContain(
          "is missing or was replaced",
        );
        expect(journalOf(homes)).toEqual(journal);
        expect(NodeFS.existsSync(homes.dest)).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "records a folder it keeps aside once, however often it is interrupted around renaming it",
    () =>
      Effect.gen(function* () {
        const homes = yield* makeHomes(1);
        const service = fakeService();
        expect(failure(yield* move(homes, service, { setAsideT3Data: true }))).toBe("");
        yield* move(homes, service, {
          undo: true,
          onStep: (step) => {
            if (step === "moved-out") NodeFS.mkdirSync(homes.dest);
          },
          killAfter: "intruder-recorded",
        });
        expect(journalOf(homes)?.folders.appeared).toHaveLength(1);
        // On the retry, a program opens the kept folder's lock just as it is set aside.
        let standIn: StandIn | undefined;
        yield* Effect.addFinalizer(() => Effect.promise(async () => void standIn?.send("exit")));
        const retried = yield* move(homes, service, {
          undo: true,
          onStep: (step) =>
            step === "intruder-kept"
              ? Effect.map(startStandIn(keptFolder(homes), true), (started) => {
                  standIn = started;
                })
              : undefined,
        });
        expect(failure(retried)).toContain("has a file open");
        expect(journalOf(homes)?.folders.appeared).toHaveLength(1);
        // Counted once, so it went back to userdata where the program opened it.
        expect(NodeFS.existsSync(NodePath.join(homes.dest, "server-owner.sqlite"))).toBe(true);
        expect(NodeFS.existsSync(NodePath.join(homes.dest, "statev2.sqlite"))).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "checks a kept folder before finishing a rollback into a T3 home that had no data",
    () =>
      Effect.gen(function* () {
        const homes = yield* makeHomes();
        const service = fakeService();
        // T3 Code creates userdata before the switch fills it, so the move rolls back.
        yield* move(homes, service, {
          onStep: (step) => {
            if (step === "switch-journaled") NodeFS.mkdirSync(homes.dest);
          },
          killAfter: "intruder-kept",
        });
        expect(journalOf(homes)?.folders.appeared).toHaveLength(1);
        const standIn = yield* startStandIn(keptFolder(homes), true);
        yield* Effect.addFinalizer(() => Effect.promise(async () => void standIn.send("exit")));
        expect(failure(yield* move(homes, service))).toContain("has a file open");
        expect(journalOf(homes)).toBeDefined();
        expect(marked(homes)).toBe(true);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "an interrupted undo into a T3 home that had no data checks again before finishing",
    () =>
      Effect.gen(function* () {
        const homes = yield* makeHomes();
        const service = fakeService();
        const before = snapshot(homes);
        expect(failure(yield* move(homes, service))).toBe("");
        const opened = tree(homes.dest);
        const standIn = yield* startStandIn(homes.dest, true);
        yield* Effect.addFinalizer(() => Effect.promise(async () => void standIn.send("exit")));
        yield* move(homes, service, { undo: true, killAfter: "moved-out" });
        // The retry finds the moved data held, puts it back and refuses.
        expect(failure(yield* move(homes, service, { undo: true }))).toContain("has a file open");
        expect(journalOf(homes)?.phase).toBe("undoing");
        expect(marked(homes)).toBe(true);
        expect(tree(homes.dest)).toEqual(opened);
        expect(yield* Effect.promise(() => standIn.send("go"))).toBe("acquired");
        expect(yield* Effect.promise(() => standIn.send("write"))).toBe("written");
        expect(NodeFS.existsSync(NodePath.join(homes.dest, "written-by-t3.txt"))).toBe(true);
        yield* Effect.promise(() => standIn.send("exit"));
        expect(failure(yield* move(homes, service, { undo: true }))).toBe("");
        expect(tree(homes.styalHome, ...LOCKS)).toEqual(before.styal);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("never takes a file whose name looks like a kept folder for one", () =>
    Effect.gen(function* () {
      const homes = yield* makeHomes(1);
      const service = fakeService();
      const before = snapshot(homes);
      yield* move(homes, service, { setAsideT3Data: true, killAfter: "set-aside" });
      const notes = NodePath.join(
        homes.t3Home,
        `userdata.appeared-during-styal-move-${NodePath.basename(stageDirOf(homes))}-notes`,
      );
      NodeFS.writeFileSync(notes, "my notes");
      expect(failure(yield* move(homes, service, { setAsideT3Data: true }))).toBe("");
      expect(NodeFS.readFileSync(notes, "utf8")).toBe("my notes");
      expect(NodeFS.statSync(homes.dest).isDirectory()).toBe(true);
      expectMoved(homes, before);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "refuses a T3 Code lock file that is a link",
    () =>
      Effect.gen(function* () {
        const homes = yield* makeHomes(1);
        const service = fakeService();
        const lock = NodePath.join(homes.dest, "server-owner.sqlite");
        NodeFS.rmSync(lock);
        NodeFS.writeFileSync(NodePath.join(homes.root, "elsewhere.sqlite"), "");
        NodeFS.symlinkSync(NodePath.join(homes.root, "elsewhere.sqlite"), lock);
        const before = snapshot(homes);
        expect(failure(yield* move(homes, service, { setAsideT3Data: true }))).toContain(
          "is a link",
        );
        expectAsBefore(homes, before, service);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "refuses while T3 Code's background service is installed, before the move and before undo",
    () =>
      Effect.gen(function* () {
        const homes = yield* makeHomes(0);
        const service = fakeService();
        const before = snapshot(homes);
        expect(failure(yield* move(homes, service, { t3ServiceOn: true }))).toContain(
          "background service is installed",
        );
        expectAsBefore(homes, before, service);
        expect(service.state.calls).toEqual([]);

        expect(failure(yield* move(homes, service))).toBe("");
        expect(failure(yield* move(homes, service, { undo: true, t3ServiceOn: true }))).toContain(
          "background service is installed",
        );
        expect(journalOf(homes)?.phase).toBe("moved");
        expect(failure(yield* move(homes, service, { undo: true }))).toBe("");
        expectAsBefore(homes, before, service);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "rolls back a switch that renamed nothing yet without waiting for T3 Code to quit",
    () =>
      Effect.gen(function* () {
        const homes = yield* makeHomes(1);
        const service = fakeService();
        const before = snapshot(homes);
        yield* move(homes, service, { setAsideT3Data: true, killAfter: "switch-journaled" });
        // The user opened T3 Code on its own data while the move was stopped.
        const running = new NodeSqlite.DatabaseSync(
          NodePath.join(homes.dest, "server-owner.sqlite"),
        );
        running.exec("BEGIN EXCLUSIVE");
        const exit = yield* move(homes, service, { undo: true });
        running.close();
        expect(failure(exit)).toBe("");
        expectAsBefore(homes, before, service);
        expect(journalOf(homes)).toBeUndefined();
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "rolls back one styal home without unmarking another move of the same data",
    () =>
      Effect.gen(function* () {
        const homes = yield* makeHomes(0);
        // No service to restore, so this rollback can finish while the other move holds the data.
        const service = fakeService(false);
        yield* move(homes, service, { killAfter: "journal-written" });
        // A second styal home whose userdata is the same folder moves it to another T3 home.
        const other = {
          ...homes,
          styalHome: NodePath.join(homes.root, ".styal-other"),
          t3Home: NodePath.join(homes.root, ".t3-other"),
          dest: NodePath.join(homes.root, ".t3-other", "userdata"),
        };
        NodeFS.mkdirSync(other.styalHome);
        NodeFS.symlinkSync(
          NodePath.join(homes.styalHome, "userdata"),
          NodePath.join(other.styalHome, "userdata"),
        );
        expect(failure(yield* move(other, fakeService(), { t3Home: other.t3Home }))).toBe("");
        expect(marked(homes)).toBe(true);

        expect(failure(yield* move(homes, service))).toBe("");
        expect(journalOf(homes)).toBeUndefined();
        // Still moved: styal must not reopen the data the other move published.
        expect(marked(homes)).toBe(true);
        expect(journalOf(other)?.phase).toBe("moved");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("on Windows, counts T3 Code's threads again right before setting its data aside", () =>
    Effect.gen(function* () {
      const homes = yield* makeHomes(0);
      const service = fakeService();
      const before = snapshot(homes);
      // Windows releases T3 Code's lock after counting: T3 Code starts, adds a thread, quits.
      const exit = yield* move(homes, service, {
        platform: "win32",
        onStep: (step) => {
          if (step === "switch-journaled")
            writeDb(
              NodePath.join(homes.dest, "statev2.sqlite"),
              "INSERT INTO orchestration_v2_projection_threads VALUES ('started meanwhile', NULL)",
            );
        },
      });
      expect(failure(exit)).toContain("already has 1 thread");
      expect(tree(homes.styalHome, ...LOCKS)).toEqual(before.styal);
      expect(NodeFS.existsSync(NodePath.join(homes.dest, "statev2.sqlite"))).toBe(true);
      expect(journalOf(homes)).toBeUndefined();
      expect(service.state.on).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "rolls back rather than publish a staged link that was pointed elsewhere while the switch was stopped",
    () =>
      Effect.gen(function* () {
        const homes = yield* makeHomes(1);
        const service = fakeService();
        const before = snapshot(homes);
        const link = (stageDir: string) => NodePath.join(stageDir, "userdata", "attachments");
        yield* move(homes, service, {
          setAsideT3Data: true,
          killAfter: "set-aside",
          stage: (stageDir) =>
            Effect.andThen(
              stageInto(stageDir),
              Effect.sync(() => NodeFS.symlinkSync("attachments-a", link(stageDir))),
            ),
        });
        NodeFS.rmSync(link(stageDirOf(homes)));
        NodeFS.symlinkSync("attachments-b", link(stageDirOf(homes)));
        expect(failure(yield* move(homes, service, { setAsideT3Data: true }))).toContain(
          "changed after the switch began",
        );
        expectAsBefore(homes, before, service);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps every userdata T3 Code left between the renames, each under its own name", () =>
    Effect.gen(function* () {
      const homes = yield* makeHomes(1);
      const service = fakeService();
      yield* move(homes, service, { setAsideT3Data: true, killAfter: "set-aside" });
      const appeared = NodePath.join(
        homes.t3Home,
        `userdata.appeared-during-styal-move-${NodePath.basename(stageDirOf(homes))}`,
      );
      // An earlier recovery already kept one; T3 Code started in the gap again since.
      NodeFS.mkdirSync(appeared);
      NodeFS.writeFileSync(NodePath.join(appeared, "first.txt"), "first");
      NodeFS.mkdirSync(homes.dest);
      NodeFS.writeFileSync(NodePath.join(homes.dest, "second.txt"), "second");
      expect(failure(yield* move(homes, service, { undo: true }))).toBe("");
      expect(NodeFS.readFileSync(NodePath.join(appeared, "first.txt"), "utf8")).toBe("first");
      expect(NodeFS.readFileSync(NodePath.join(`${appeared}-2`, "second.txt"), "utf8")).toBe(
        "second",
      );
      expect(journalOf(homes)).toBeUndefined();
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses a journal copied along with its styal home", () =>
    Effect.gen(function* () {
      const homes = yield* makeHomes(1);
      const service = fakeService();
      expect(failure(yield* move(homes, service, { setAsideT3Data: true }))).toBe("");
      const copy = { ...homes, styalHome: NodePath.join(homes.root, ".styal-backup") };
      NodeFS.cpSync(homes.styalHome, copy.styalHome, { recursive: true });
      const found = snapshot(homes);
      expect(failure(yield* move(copy, service, { undo: true }))).toContain(
        "copied along with this styal home",
      );
      expect(snapshot(homes)).toEqual(found);
      expect(journalOf(copy)?.phase).toBe("moved");
      expect(failure(yield* move(homes, service, { undo: true }))).toBe("");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "refuses a staging folder that links into T3 Code's userdata",
    () =>
      Effect.gen(function* () {
        const homes = yield* makeHomes(1);
        const service = fakeService();
        NodeFS.symlinkSync(homes.dest, NodePath.join(homes.t3Home, ".styal-move"));
        const before = snapshot(homes);
        expect(failure(yield* move(homes, service, { setAsideT3Data: true }))).toContain(
          "is a link or a file",
        );
        expect(snapshot(homes)).toEqual(before);
        expect(NodeFS.readdirSync(homes.dest).toSorted()).toEqual([
          "server-owner.sqlite",
          "settings.json",
          "statev2.sqlite",
        ]);
        expect(service.state.calls).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "rolls back rather than publish staged data that changed while the switch was stopped",
    () =>
      Effect.gen(function* () {
        const homes = yield* makeHomes(1);
        const service = fakeService();
        const before = snapshot(homes);
        yield* move(homes, service, { setAsideT3Data: true, killAfter: "set-aside" });
        // An edit that keeps every row count the completion marker checks.
        NodeFS.appendFileSync(NodePath.join(stageDirOf(homes), "userdata", "settings.json"), " ");
        expect(failure(yield* move(homes, service, { setAsideT3Data: true }))).toContain(
          "changed after the switch began",
        );
        expectAsBefore(homes, before, service);
        expect(journalOf(homes)).toBeUndefined();
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("waits for no styal command: refuses while one has styal's database open", () =>
    Effect.gen(function* () {
      const homes = yield* makeHomes(0);
      const service = fakeService();
      const before = snapshot(homes);
      // What every styal command holds while its database is open.
      const command = new NodeSqlite.DatabaseSync(
        NodePath.join(homes.styalHome, "userdata", MOVE_FENCE_FILE),
      );
      command.exec("BEGIN");
      command.prepare("SELECT count(*) FROM sqlite_schema").get();
      let staged = false;
      const exit = yield* move(homes, service, {
        stage: (stageDir) =>
          Effect.andThen(
            Effect.sync(() => {
              staged = true;
            }),
            stageInto(stageDir),
          ),
      });
      command.close();
      expect(failure(exit)).toContain("A styal command is still using");
      expect(staged).toBe(false);
      expectAsBefore(homes, before, service);
      expect(service.state.calls).toEqual(["suspend", "resume"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("runs one mover at a time per T3 Code home", () =>
    Effect.gen(function* () {
      const homes = yield* makeHomes(0);
      const service = fakeService();
      const before = snapshot(homes);
      NodeFS.mkdirSync(NodePath.join(homes.t3Home, ".styal-move"));
      const other = new NodeSqlite.DatabaseSync(
        NodePath.join(homes.t3Home, ".styal-move", "mover.lock"),
      );
      other.exec("BEGIN EXCLUSIVE");
      for (const undo of [false, true])
        expect(failure(yield* move(homes, service, { undo }))).toContain(
          "Another `styal move-to-t3` is running",
        );
      other.close();
      expectAsBefore(homes, before, service);
      expect(service.state.calls).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    ["on trial", JSON.stringify({ activeVersion: "0.1.14", update: { status: "pending" } })],
    ["unreadable", "{"],
  ] as const)(
    "refuses to move or undo while T3 Code's service state is %s, as a failed trial restores a backup",
    ([, state]) =>
      Effect.gen(function* () {
        const homes = yield* makeHomes(0);
        const service = fakeService();
        const statePath = NodePath.join(homes.t3Home, "runtime", "service-state.json");
        NodeFS.mkdirSync(NodePath.dirname(statePath));
        NodeFS.writeFileSync(statePath, state);
        const before = snapshot(homes);
        expect(failure(yield* move(homes, service))).toContain("puts back an older copy");
        expectAsBefore(homes, before, service);

        NodeFS.rmSync(statePath);
        expect(failure(yield* move(homes, service))).toBe("");
        NodeFS.writeFileSync(statePath, state);
        expect(failure(yield* move(homes, service, { undo: true }))).toContain(
          "puts back an older copy",
        );
        expect(journalOf(homes)?.phase).toBe("moved");
        NodeFS.rmSync(statePath);
        expect(failure(yield* move(homes, service, { undo: true }))).toBe("");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses a T3 Code home and styal home inside one another", () =>
    Effect.gen(function* () {
      const homes = yield* makeHomes(0);
      const service = fakeService();
      const before = snapshot(homes);
      expect(
        failure(yield* move(homes, service, { t3Home: NodePath.join(homes.styalHome, "t3") })),
      ).toContain("inside one another");
      expect(
        failure(yield* move(homes, service, { t3Home: NodePath.dirname(homes.styalHome) })),
      ).toContain("inside one another");
      expectAsBefore(homes, before, service);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "refuses a styal userdata that links into T3 Code's",
    () =>
      Effect.gen(function* () {
        const homes = yield* makeHomes(0);
        const service = fakeService();
        const linked = NodePath.join(homes.dest, "styal-data");
        NodeFS.renameSync(NodePath.join(homes.styalHome, "userdata"), linked);
        NodeFS.symlinkSync(linked, NodePath.join(homes.styalHome, "userdata"));
        const before = snapshot(homes);
        expect(failure(yield* move(homes, service))).toContain("inside one another");
        expect(snapshot(homes)).toEqual(before);
        expect(service.state.calls).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "keeps T3 Code from starting on either folder while they are renamed",
    () =>
      Effect.gen(function* () {
        const homes = yield* makeHomes(0);
        // T3 Code never started here, so stock's lock file does not exist yet.
        NodeFS.rmSync(NodePath.join(homes.dest, "server-owner.sqlite"));
        const service = fakeService();
        const tried: Array<[MoveStep, string]> = [];
        const startStock = (step: MoveStep) => {
          if (["journal-written", "service-suspended", "staged", "marker-removed"].includes(step))
            return;
          // Whichever folder is at T3 Code's userdata now, or about to be.
          for (const folder of [homes.dest, NodePath.join(stageDirOf(homes), "userdata")]) {
            if (!NodeFS.existsSync(folder)) continue;
            // As stock does: create the lock file when missing, then take it.
            const lock = NodePath.join(folder, "server-owner.sqlite");
            if (!NodeFS.existsSync(lock)) NodeFS.closeSync(NodeFS.openSync(lock, "a"));
            const stock = new NodeSqlite.DatabaseSync(lock);
            try {
              stock.exec("BEGIN EXCLUSIVE");
              tried.push([step, "started"]);
            } catch {
              tried.push([step, "blocked"]);
            } finally {
              stock.close();
            }
          }
        };
        expect(failure(yield* move(homes, service, { onStep: startStock }))).toBe("");
        expect(failure(yield* move(homes, service, { undo: true, onStep: startStock }))).toBe("");
        expect(tried.length).toBeGreaterThan(0);
        expect(tried.filter(([, outcome]) => outcome === "started")).toEqual([]);
        // The held locks leave nothing behind in the renamed folders.
        expect(NodeFS.readdirSync(homes.dest).filter((name) => name.endsWith("-journal"))).toEqual(
          [],
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live.runIf(HostProcess.Platform.defaultValue() === "win32")(
    "refuses cleanly when Windows keeps a file in T3 Code's userdata open",
    () =>
      Effect.gen(function* () {
        const homes = yield* makeHomes(0);
        const service = fakeService();
        const before = snapshot(homes);
        // SQLite opens without FILE_SHARE_DELETE, as antivirus and the indexer often do.
        const held = new NodeSqlite.DatabaseSync(NodePath.join(homes.dest, "statev2.sqlite"));
        held.prepare("SELECT count(*) FROM orchestration_v2_projection_threads").get();
        const exit = yield* move(homes, service);
        held.close();
        expect(failure(exit)).toContain("Windows kept a file");
        expectAsBefore(homes, before, service);
        expect(journalOf(homes)).toBeUndefined();
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("findOpeners", () => {
  const posixOnly = it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32");
  const scratch = Effect.fn("scratch")(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "move-openers-" });
    const folder = NodePath.join(root, "userdata");
    NodeFS.mkdirSync(folder);
    NodeFS.writeFileSync(NodePath.join(folder, "server-owner.sqlite"), "");
    return { root, folder: NodeFS.realpathSync.native(folder) };
  });
  /** A stand-in for lsof at an absolute path that prints and exits as told. */
  const fakeLsof = (root: string, code: number, stdout: string, stderr: string) => {
    const path = NodePath.join(root, `lsof-${NodeCrypto.randomUUID()}`);
    NodeFS.writeFileSync(`${path}.out`, stdout);
    NodeFS.writeFileSync(`${path}.err`, stderr);
    NodeFS.writeFileSync(
      path,
      `#!/bin/sh\ncat '${path}.out'\ncat '${path}.err' >&2\nexit ${code}\n`,
      {
        mode: 0o755,
      },
    );
    return { lsof: path, proc: "/nonexistent" };
  };
  const outcome = (folder: string, platform: NodeJS.Platform, probe: OpenFileProbe) => {
    try {
      return findOpeners(folder, platform, probe);
    } catch (cause) {
      return `can't tell: ${cause instanceof Error ? cause.message : String(cause)}`;
    }
  };

  posixOnly("reads lsof only when it reports no error and every line is a record", () =>
    Effect.gen(function* () {
      const { root, folder } = yield* scratch();
      const own = NodeProcess.pid;
      const cases: ReadonlyArray<[number, string, string, unknown]> = [
        // Nothing open: lsof exits 1 and prints nothing.
        [1, "", "", []],
        [0, `p${own}\nf3\np4242\nf5\n`, "", [4242]],
        [1, "p4242\nf5\n", "", [4242]],
        [1, "", "lsof: WARNING: can't stat() of /x: Permission denied", "exited 1: lsof: WARNING"],
        [1, "p4242\nf5\n", "lsof: status error on /x", "exited 1: lsof: status error"],
        [0, "COMMAND PID USER\nnode 4242 me\n", "", "printed what the move cannot read"],
        [2, "", "", "lsof exited 2"],
        // A file record must follow the process record it belongs to.
        [0, "f3\np4242\n", "", "printed what the move cannot read"],
      ];
      for (const [code, stdout, stderr, expected] of cases) {
        const found = outcome(folder, "darwin", fakeLsof(root, code, stdout, stderr));
        if (typeof expected === "string") expect(found).toContain(expected);
        else expect(found).toEqual(expected);
      }
      expect(outcome(folder, "darwin", { lsof: NodePath.join(root, "missing"), proc: "" })).toMatch(
        /^can't tell: /,
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  posixOnly(
    "checks every process whose open files can be read, and excuses one that cannot be read only by its credentials",
    () =>
      Effect.gen(function* () {
        const { root, folder } = yield* scratch();
        const proc = NodePath.join(root, "proc");
        const uid = NodeProcess.getuid?.() ?? 0;
        // The same folder spelled another way, as a link or bind mount would.
        const alias = NodePath.join(root, "alias");
        NodeFS.symlinkSync(folder, alias);
        const fakeProcess = (
          pid: number | "self",
          files: {
            readonly name?: string;
            /** Real, effective, saved and filesystem user. */
            readonly uids?: readonly [number, number, number, number];
            readonly caps?: string;
            readonly parent?: number;
            readonly fd?: "readable" | "unreadable" | "a file" | "through a link";
            readonly state?: string;
          },
        ) => {
          const entry = NodePath.join(proc, String(pid));
          NodeFS.mkdirSync(entry, { recursive: true });
          NodeFS.writeFileSync(
            NodePath.join(entry, "status"),
            [
              `Name:\t${files.name ?? "node"}`,
              `PPid:\t${files.parent ?? 1}`,
              `Uid:\t${(files.uids ?? [uid, uid, uid, uid]).join("\t")}`,
              `CapPrm:\t${files.caps ?? "0000000000000000"}`,
              "",
            ].join("\n"),
          );
          NodeFS.writeFileSync(
            NodePath.join(entry, "stat"),
            `${pid} (x) ${files.state ?? "S"} 1\n`,
          );
          const fd = NodePath.join(entry, "fd");
          if (files.fd === "a file") NodeFS.writeFileSync(fd, "");
          else if (files.fd !== undefined) {
            NodeFS.mkdirSync(fd);
            NodeFS.symlinkSync(
              NodePath.join(files.fd === "through a link" ? alias : folder, "server-owner.sqlite"),
              NodePath.join(fd, "3"),
            );
            if (files.fd === "unreadable") NodeFS.chmodSync(fd, 0o000);
          }
        };
        const reset = () => {
          if (NodeFS.existsSync(proc))
            for (const pid of NodeFS.readdirSync(proc)) {
              const fd = NodePath.join(proc, pid, "fd");
              if (NodeFS.statSync(fd, { throwIfNoEntry: false })?.isDirectory())
                NodeFS.chmodSync(fd, 0o700);
            }
          NodeFS.rmSync(proc, { recursive: true, force: true });
          NodeFS.mkdirSync(proc);
          fakeProcess("self", {});
        };
        yield* Effect.addFinalizer(() => Effect.sync(reset));
        const scan = () => outcome(folder, "linux", { lsof: "", proc });

        reset();
        fakeProcess(101, { fd: "readable" });
        fakeProcess(108, { fd: "through a link" });
        // Readable, so checked whatever its credentials: here a different saved user.
        fakeProcess(110, { fd: "readable", uids: [uid, uid, uid + 1, uid] });
        // Exited between listing and reading.
        NodeFS.mkdirSync(NodePath.join(proc, "103"));
        expect(scan()).toEqual([101, 108, 110]);

        reset();
        fakeProcess(102, { fd: "a file" });
        expect(scan()).toMatch(/^can't tell: .*process 102/);

        // Root can read anything, so unreadable cannot be staged.
        if (NodeProcess.getuid?.() !== 0) {
          reset();
          // On its way out: unreadable, then a zombie.
          fakeProcess(104, { fd: "unreadable", state: "Z" });
          fakeProcess(107, { fd: "unreadable", uids: [uid + 1, uid + 1, uid + 1, uid + 1] });
          // Started by this user but acting as root, as sudo does.
          fakeProcess(109, { fd: "unreadable", uids: [uid, 0, 0, 0] });
          // The systemd user manager holds a capability this process lacks.
          fakeProcess(120, { fd: "unreadable", name: "systemd", caps: "0000000800000000" });
          expect(scan()).toEqual([]);

          // A denied open file does not hide the readable lock after it.
          reset();
          const denied = NodePath.join(root, "denied");
          NodeFS.mkdirSync(denied);
          NodeFS.writeFileSync(NodePath.join(denied, "x"), "");
          fakeProcess(111, { fd: "readable", uids: [uid, uid, uid + 1, uid] });
          NodeFS.renameSync(
            NodePath.join(proc, "111", "fd", "3"),
            NodePath.join(proc, "111", "fd", "4"),
          );
          NodeFS.symlinkSync(NodePath.join(denied, "x"), NodePath.join(proc, "111", "fd", "3"));
          NodeFS.chmodSync(denied, 0o000);
          const found = scan();
          NodeFS.chmodSync(denied, 0o700);
          expect(found).toEqual([111]);

          // Neither a name nor a parent's privileges prove anything about a process's own files.
          reset();
          fakeProcess(120, { fd: "unreadable", name: "systemd", caps: "0000000800000000" });
          fakeProcess(121, { fd: "unreadable", name: "gpg-agent", parent: 120 });
          expect(scan()).toMatch(/^can't tell: .*process 121/);
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  posixOnly("swaps back when it cannot tell whether a program has T3 Code's data open", () =>
    Effect.gen(function* () {
      const homes = yield* makeHomes(1);
      const service = fakeService();
      const before = snapshot(homes);
      const lsof = NodePath.join(homes.root, "lsof");
      NodeFS.writeFileSync(lsof, "#!/bin/sh\necho 'lsof: status error' >&2\nexit 1\n", {
        mode: 0o755,
      });
      const exit = yield* move(homes, service, {
        setAsideT3Data: true,
        platform: "darwin",
        openFiles: { lsof, proc: "/nonexistent" },
      });
      expect(failure(exit)).toContain("could not tell whether a program has a file open");
      expectAsBefore(homes, before, service);
      expect(journalOf(homes)).toBeUndefined();
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
