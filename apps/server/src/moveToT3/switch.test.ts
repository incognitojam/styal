// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics globalJsonInEffect:off
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import * as NodeSqlite from "node:sqlite";

import { describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import * as TestConsole from "effect/testing/TestConsole";
import { expect } from "vite-plus/test";

import { runMoveToT3 } from "../cli/moveToT3.ts";
import * as BootService from "../cloud/bootService.ts";
import { copyFileBytesPromise } from "../fileCopy.ts";
import * as NodeServices from "../nodeServices.ts";
import { STOCK_ENGINE_VERSION } from "./engine.ts";
import { STAGE_COMPLETE_FILE } from "./firstBoot.ts";
import { historySource } from "./includeHistory.ts";
import { MOVED_MARKER_FILE } from "./marker.ts";
import { JOURNAL_FILE, type MoveStep } from "./switch.ts";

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
       CREATE TABLE orchestration_v2_projection_messages (message_id TEXT, text TEXT DEFAULT 'first');
       INSERT INTO orchestration_v2_projection_messages(message_id) VALUES ('m1'), ('m2'), ('m3');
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
const MARKER = `userdata/${MOVED_MARKER_FILE}`;
const snapshot = (homes: Homes) => ({
  styal: tree(homes.styalHome),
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

const move = (
  homes: Homes,
  service: Service,
  options: {
    readonly historyToken?: string;
    readonly undo?: boolean;
    readonly desktopMove?: boolean;
    readonly setAsideT3Data?: boolean;
    /** Stops the run after this step as a kill would: no rollback, only open files close. */
    readonly killAfter?: MoveStep;
    readonly duringPrepare?: () => void;
    readonly afterSetAside?: () => void;
    readonly stage?: (stageDir: string) => Effect.Effect<void>;
    readonly environment?: Record<string, string>;
    readonly t3Home?: string;
  } = {},
) =>
  runMoveToT3({
    baseDir: Option.some(homes.styalHome),
    t3Home: Option.fromNullishOr(options.t3Home),
    ...(options.historyToken ? { historyToken: options.historyToken } : {}),
    undo: options.undo ?? false,
    desktopMove: options.desktopMove ?? false,
    setAsideT3Data: options.setAsideT3Data ?? false,
    prepare: () =>
      Effect.sync(() => {
        options.duringPrepare?.();
        return options.stage ?? ((stageDir: string) => stageInto(stageDir));
      }),
    step: (step) =>
      step === options.killAfter
        ? Effect.interrupt
        : step === "set-aside" && options.afterSetAside
          ? Effect.sync(options.afterSetAside)
          : Effect.void,
  }).pipe(
    Effect.provide(service.layer),
    Effect.provideService(HostProcess.HomeDirectory, homes.root),
    Effect.provideService(HostProcess.Platform, HostProcess.Platform.defaultValue()),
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
  expect(tree(homes.styalHome, MARKER, JOURNAL_FILE)).toEqual(before.styal);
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

/** A temporary folder on another drive than the tests' homes, where one exists. */
const OTHER_DRIVE = ["/dev/shm"].find(
  (dir) =>
    NodeFS.statSync(dir, { throwIfNoEntry: false })?.dev !== undefined &&
    NodeFS.statSync(dir).dev !== NodeFS.statSync(NodeOS.tmpdir()).dev,
);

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
      expect(failure(yield* move(homes, service, { desktopMove: true }))).toBe("");
      expectMoved(homes, before);
      expect(journalOf(homes)?.folders.original).toBeNull();
      expect(failure(yield* move(homes, service, { undo: true }))).toBe("");
      expect(snapshot(homes)).toEqual(before);
      expect(service.state).toEqual({ on: false, calls: [] });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "restores service and clears the marker if included T3 data changes during verification",
    () =>
      Effect.gen(function* () {
        const homes = yield* makeHomes(2);
        const service = fakeService();
        const info = historySource(homes.dest)!;
        const result = yield* move(homes, service, {
          desktopMove: true,
          setAsideT3Data: true,
          historyToken: info.stamp,
          stage: (dir) =>
            Effect.gen(function* () {
              yield* stageInto(dir);
              writeDb(
                info.file,
                "INSERT INTO orchestration_v2_projection_threads VALUES ('late',NULL)",
              );
            }),
        });
        expect(failure(result)).toContain("Couldn’t safely include");
        expect(service.state.calls).toEqual(["suspend", "resume"]);
        expect(journalOf(homes)).toBeUndefined();
        expect(marked(homes)).toBe(false);
        using db = new NodeSqlite.DatabaseSync(info.file, { readOnly: true });
        expect(
          db
            .prepare(
              "SELECT thread_id FROM orchestration_v2_projection_threads WHERE thread_id='late'",
            )
            .get()?.thread_id,
        ).toBe("late");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
  it.effect.each(["database", "wal"])("rolls back a live %s change between renames", (problem) =>
    Effect.gen(function* () {
      const homes = yield* makeHomes(1);
      const before = snapshot(homes);
      const service = fakeService();
      using handles = new DisposableStack();
      const result = yield* move(homes, service, {
        setAsideT3Data: true,
        stage: (dir) =>
          Effect.gen(function* () {
            yield* stageInto(dir);
            if (problem === "wal")
              writeDb(NodePath.join(dir, "userdata", "statev2.sqlite"), "PRAGMA journal_mode=WAL");
          }),
        afterSetAside: () => {
          const db = NodePath.join(stageDirOf(homes), "userdata", "statev2.sqlite");
          const edit =
            "UPDATE orchestration_v2_projection_messages SET text='other' WHERE message_id='m1'";
          if (problem === "database") writeDb(db, edit);
          else {
            const main = NodeFS.readFileSync(db);
            const writer = handles.use(new NodeSqlite.DatabaseSync(db));
            writer.exec(edit);
            expect(NodeFS.statSync(db + "-wal").size).toBeGreaterThan(0);
            expect(NodeFS.readFileSync(db)).toEqual(main);
          }
        },
      });
      expect(failure(result)).toContain("cannot be switched in");
      expect(service.state.calls).toEqual(["suspend", "resume"]);
      expectAsBefore(homes, before, service);
      expect(marked(homes)).toBe(false);
      expect(journalOf(homes)).toBeUndefined();
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
  const interruptedCases = [
    "database",
    "wal",
    "old journal",
    "source",
    "staged",
    "nested edit",
    "nested extra",
    "nested unchanged",
    "shadow",
    "missing",
    "restart",
    "unchanged",
    "before",
  ] as const;
  it.effect.each(interruptedCases)(
    "rechecks the staged database, included attachments and locks across renames (%s)",
    (problem) =>
      Effect.gen(function* () {
        const homes = yield* makeHomes(1);
        const service = fakeService();
        const makeFile = (folder: string) => {
          const dir = NodePath.join(folder, "attachments");
          NodeFS.mkdirSync(dir);
          NodeFS.writeFileSync(NodePath.join(dir, "image.png"), "original");
        };
        makeFile(homes.dest);
        const hash = (value: string) => NodeCrypto.createHash("sha256").update(value).digest("hex");
        const nested = problem.startsWith("nested ");
        const source = nested ? "image/pixel.png" : "image.png";
        if (nested) {
          const media = NodePath.join(homes.dest, "attachments");
          NodeFS.mkdirSync(NodePath.join(media, "image"));
          NodeFS.renameSync(NodePath.join(media, "image.png"), NodePath.join(media, source));
        }
        const manifest = JSON.stringify([
          ["image.png", hash("original"), ...(nested ? ["pixel.png"] : [])],
        ]);
        const token = historySource(homes.dest)!.stamp + "0".repeat(64) + hash(manifest);
        const interrupted = yield* move(homes, service, {
          setAsideT3Data: true,
          historyToken: token,
          ...(problem === "before" ? {} : { killAfter: "set-aside" as const }),
          stage: (dir) =>
            Effect.gen(function* () {
              yield* stageInto(dir);
              makeFile(NodePath.join(dir, "userdata"));
              NodeFS.writeFileSync(NodePath.join(dir, "included-files.json"), manifest);
              if (problem === "before")
                NodeFS.writeFileSync(
                  NodePath.join(dir, "userdata", "attachments", "image.png"),
                  "modified",
                );
            }),
        });
        expect(Exit.isFailure(interrupted)).toBe(true);
        if (problem !== "before") {
          const journal = journalOf(homes);
          const database = NodePath.join(journal.stageDir, "userdata", "statev2.sqlite");
          const edit =
            "UPDATE orchestration_v2_projection_messages SET text='other' WHERE message_id='m1'";
          if (problem === "database") writeDb(database, edit);
          if (problem === "old journal") {
            delete journal.stagedDatabaseSha256;
            NodeFS.writeFileSync(
              NodePath.join(homes.styalHome, JOURNAL_FILE),
              JSON.stringify(journal),
            );
          }
          using writer = problem === "wal" ? new NodeSqlite.DatabaseSync(database) : undefined;
          writer?.exec("PRAGMA journal_mode=WAL;" + edit);
          const file = NodePath.join(
            problem === "source"
              ? journal.folders.setAside
              : NodePath.join(journal.stageDir, "userdata"),
            "attachments",
            "image.png",
          );
          if (problem === "nested edit" || problem === "nested extra")
            NodeFS.writeFileSync(
              NodePath.join(
                journal.folders.setAside,
                "attachments",
                problem === "nested edit" ? source : "image/other.png",
              ),
              "modified",
            );
          if (problem === "shadow")
            NodeFS.writeFileSync(NodePath.join(NodePath.dirname(file), "image.jpg"), "modified");
          if (problem === "missing") NodeFS.unlinkSync(file);
          if (problem === "source" || problem === "staged") NodeFS.writeFileSync(file, "modified");
          if (problem === "restart") {
            using lock = new NodeSqlite.DatabaseSync(
              NodePath.join(journal.folders.setAside, "server-owner.sqlite"),
            );
            lock.exec("BEGIN EXCLUSIVE");
            expect(failure(yield* move(homes, service))).toContain("T3 Code is running");
          }
          const result = yield* move(homes, service, { undo: problem === "restart" });
          if (
            problem === "unchanged" ||
            problem === "nested unchanged" ||
            problem === "old journal"
          ) {
            expect(failure(result)).toBe("");
            expect(marked(homes)).toBe(true);
            return;
          }
          if (problem === "restart") expect(failure(result)).toBe("");
          else if (problem === "database" || problem === "wal")
            expect(failure(result)).toContain("cannot be switched in");
          else expect(failure(result)).toContain("safely include");
        }
        expect(service.state.calls).toEqual(["suspend", "resume"]);
        expect(marked(homes)).toBe(false);
        expect(journalOf(homes)).toBeUndefined();
        expect(NodeFS.readFileSync(NodePath.join(homes.dest, "attachments", source), "utf8")).toBe(
          problem === "source" || problem === "nested edit" ? "modified" : "original",
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
  it.effect("requires desktop consent for zero-thread data at preflight and after staging", () =>
    Effect.gen(function* () {
      const homes = yield* makeHomes();
      const service = fakeService();
      NodeFS.mkdirSync(homes.dest);
      const settings = NodePath.join(homes.dest, "settings.json");
      const late = yield* move(homes, service, {
        desktopMove: true,
        stage: (dir) =>
          Effect.gen(function* () {
            yield* stageInto(dir);
            NodeFS.writeFileSync(settings, '{"theme":"dark"}');
          }),
      });
      expect(failure(late)).toContain("T3 Code");
      expect(NodeFS.readFileSync(settings, "utf8")).toBe('{"theme":"dark"}');
      expect(service.state.calls).toEqual(["suspend", "resume"]);
      expect(journalOf(homes)).toBeUndefined();
      expect(marked(homes)).toBe(false);

      NodeFS.unlinkSync(settings);
      writeDb(
        NodePath.join(homes.dest, "statev2.sqlite"),
        threadsTable(0) +
          "CREATE TABLE projection_projects (project_id TEXT); INSERT INTO projection_projects VALUES ('p');",
      );
      const before = snapshot(homes);
      expect(failure(yield* move(homes, service, { desktopMove: true }))).toContain("T3 Code");
      expectAsBefore(homes, before, service);
      expect(service.state.calls).toEqual(["suspend", "resume"]);
      yield* TestClock.adjust("1 second");
      expect(
        failure(yield* move(homes, service, { desktopMove: true, setAsideT3Data: true })),
      ).toBe("");
      expectMoved(homes, before);
      expect(failure(yield* move(homes, service, { undo: true, desktopMove: true }))).toBe("");
      expectAsBefore(homes, before, service);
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
      const statePath = NodePath.join(homes.styalHome, "runtime", "service-state.json");
      const startTrial = () =>
        NodeFS.writeFileSync(
          statePath,
          JSON.stringify({ activeVersion: "1.0.0", update: { status: "pending" } }),
        );
      startTrial();
      const before = snapshot(homes);
      expect(failure(yield* move(homes, service))).toContain("puts back an older copy");
      expectAsBefore(homes, before, service);
      expect(service.state.calls).toEqual([]);

      NodeFS.unlinkSync(statePath);
      const late = yield* move(homes, service, { duringPrepare: startTrial });
      expect(failure(late)).toContain("puts back an older copy");
      expectAsBefore(homes, before, service);
      expect(service.state.calls).toEqual(["suspend", "resume"]);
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

          if (killAfter === "moved-in") {
            const work = NodePath.join(homes.dest, "new-work.txt");
            NodeFS.writeFileSync(work, "new work");
            writeDb(
              NodePath.join(homes.dest, "statev2.sqlite"),
              "UPDATE orchestration_v2_projection_messages SET text='new work'",
            );
            const lock = new NodeSqlite.DatabaseSync(
              NodePath.join(homes.styalHome, "userdata", "server-owner.sqlite"),
            );
            lock.exec("BEGIN EXCLUSIVE");
            const refused = yield* move(homes, service);
            lock.close();
            expect(failure(refused)).toContain("styal is running");
            expect(service.state.calls).toEqual(["suspend"]);
            expect(marked(homes)).toBe(true);
            expect(journalOf(homes)?.phase).toBe("switching");
            expect(NodeFS.readFileSync(work, "utf8")).toBe("new work");
          }
          if (recovery === "undo") {
            const saved = NodePath.join(journalOf(homes).stageDir, "userdata");
            expect(failure(yield* move(homes, service, { undo: true }))).toBe("");
            const output = (yield* TestConsole.logLines).join("\n");
            expect(output.includes(saved)).toBe(killAfter === "moved-in");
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
          if (killAfter === "moved-in") {
            using installed = new NodeSqlite.DatabaseSync(
              NodePath.join(homes.dest, "statev2.sqlite"),
              { readOnly: true },
            );
            expect(
              installed.prepare("SELECT text FROM orchestration_v2_projection_messages").get()
                ?.text,
            ).toBe("new work");
          }
          expect(service.state.on).toBe(false);
          expect(failure(yield* move(homes, service, { undo: true }))).toBe("");
          expectAsBefore(homes, before, service);
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("finishes restoring styal after undo even if T3 Code created fresh data", () =>
    Effect.gen(function* () {
      const homes = yield* makeHomes();
      const service = fakeService();
      expect(failure(yield* move(homes, service))).toBe("");
      const killed = yield* move(homes, service, { undo: true, killAfter: "marker-removed" });
      expect(Exit.isFailure(killed) && Cause.hasInterruptsOnly(killed.cause)).toBe(true);
      expect(service.state.on).toBe(false);
      NodeFS.mkdirSync(homes.dest);
      const work = NodePath.join(homes.dest, "new-work.txt");
      NodeFS.writeFileSync(work, "new work");
      expect(failure(yield* move(homes, service, { undo: true }))).toBe("");
      expect(NodeFS.readFileSync(work, "utf8")).toBe("new work");
      expect(service.state.calls).toEqual(["suspend", "resume"]);
      expect(journalOf(homes)).toBeUndefined();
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

  it.effect.each(["moved elsewhere", "lost, as an unsynced entry is on power loss"] as const)(
    "changes nothing when the folders match no layout the move leaves: staged data %s",
    (what) =>
      Effect.gen(function* () {
        const homes = yield* makeHomes(1);
        const service = fakeService();
        const original = tree(homes.dest);
        yield* move(homes, service, { setAsideT3Data: true, killAfter: "set-aside" });
        const staged = NodePath.join(stageDirOf(homes), "userdata");
        if (what === "moved elsewhere")
          NodeFS.renameSync(staged, NodePath.join(stageDirOf(homes), "elsewhere"));
        else NodeFS.rmSync(staged, { recursive: true });
        const found = snapshot(homes);
        const journal = journalOf(homes);
        for (const undo of [false, true]) {
          expect(failure(yield* move(homes, service, { undo, setAsideT3Data: true }))).toContain(
            "rather than guess",
          );
          expect(snapshot(homes)).toEqual(found);
          expect(journalOf(homes)).toEqual(journal);
        }
        // T3 Code's own data stays set aside, whole.
        expect(tree(journal.folders.setAside)).toEqual(original);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.skipIf(NodeProcess.getuid?.() === 0)(
    "moves and undoes staged data holding a read-only file",
    () =>
      Effect.gen(function* () {
        const homes = yield* makeHomes(0);
        const service = fakeService();
        const source = NodePath.join(homes.styalHome, "userdata", "attachment.png");
        NodeFS.writeFileSync(source, "image");
        NodeFS.chmodSync(source, 0o444);
        const before = snapshot(homes);
        const exit = yield* move(homes, service, {
          stage: (stageDir) =>
            Effect.andThen(
              stageInto(stageDir),
              Effect.promise(async () => {
                const attachment = NodePath.join(stageDir, "userdata", "attachment.png");
                await copyFileBytesPromise(source, attachment, { flags: "wx" });
                expect(NodeFS.statSync(attachment).mode & 0o200).toBe(0);
              }),
            ),
        });
        expect(failure(exit)).toBe("");
        expectMoved(homes, before);
        const moved = NodePath.join(homes.dest, "attachment.png");
        expect(NodeFS.readFileSync(moved, "utf8")).toBe("image");
        expect(NodeFS.statSync(moved).mode & 0o200).toBe(0);
        expect(NodeFS.statSync(source).mode & 0o200).toBe(0);
        expect(failure(yield* move(homes, service, { undo: true }))).toBe("");
        expectAsBefore(homes, before, service);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("undoes a move whose staging folder was cleaned up since", () =>
    Effect.gen(function* () {
      const homes = yield* makeHomes(1);
      const service = fakeService();
      const before = snapshot(homes);
      expect(failure(yield* move(homes, service, { setAsideT3Data: true }))).toBe("");
      const stageDir = stageDirOf(homes);
      NodeFS.rmSync(stageDir, { recursive: true });
      expect(failure(yield* move(homes, service, { undo: true }))).toBe("");
      expectAsBefore(homes, before, service);
      expect(NodeFS.existsSync(NodePath.join(stageDir, "userdata", "statev2.sqlite"))).toBe(true);
      expect(NodeFS.existsSync(NodePath.join(stageDir, "returned-from-t3.json"))).toBe(true);
      expect((yield* TestConsole.logLines).join("\n")).toContain(
        NodePath.join(stageDir, "userdata"),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.runIf(OTHER_DRIVE !== undefined)(
    "moves into a T3 Code home that links to another drive",
    () =>
      Effect.gen(function* () {
        const homes = yield* makeHomes(1);
        const service = fakeService();
        const elsewhere = NodeFS.mkdtempSync(NodePath.join(OTHER_DRIVE!, "move-switch-t3-"));
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => NodeFS.rmSync(elsewhere, { recursive: true, force: true })),
        );
        NodeFS.cpSync(homes.t3Home, elsewhere, { recursive: true });
        NodeFS.rmSync(homes.t3Home, { recursive: true });
        NodeFS.symlinkSync(elsewhere, homes.t3Home);
        const before = snapshot(homes);
        expect(failure(yield* move(homes, service, { setAsideT3Data: true }))).toBe("");
        expectMoved(homes, before);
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
