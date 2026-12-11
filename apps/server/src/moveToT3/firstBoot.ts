// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics globalJsonInEffect:off
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { WindowsRegistry } from "@t3tools/shared/managedPolicyFile";
import * as NetService from "@t3tools/shared/Net";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest } from "effect/http";

import { STOCK_ENGINE_VERSION, type StockEngineAsset, unpackStockEngine } from "./engine.ts";
import { checkStockHome, firstOutstandingRecovery } from "./gate.ts";
import { findNetworkPaths } from "./networkPaths.ts";
import { type ParentGuard, startParentGuard } from "./parentGuard.ts";
import { MoveToT3Failed, MoveToT3Refusal } from "./refusal.ts";

/** Stock v0.1.14's last migration; first boot must reach exactly this ledger. */
const STOCK_LEDGER = 130;

/**
 * Stock sweeps for threads to settle when it starts and then every minute, so settlements are
 * final once nothing changed for longer than one sweep, as the reviewed kit waited.
 */
export const FIRST_BOOT_TIMING = {
  poll: Duration.seconds(2),
  startWithin: Duration.minutes(60),
  settleWithin: Duration.minutes(20),
  stableFor: Duration.seconds(90),
  settleAtLeast: Duration.minutes(2),
  stopWithin: Duration.minutes(2),
  /** After a forced stop, how long its exit may take to be reported. */
  exitWithin: Duration.seconds(30),
  progressEvery: Duration.seconds(30),
};
export type FirstBootTiming = typeof FIRST_BOOT_TIMING;

/**
 * Stock creates an enabled instance for each of these driver ids that settings do not name
 * (`deriveProviderInstanceConfigMap` at the tag); naming each one disabled stops every probe.
 */
const STOCK_DEFAULT_PROVIDER_IDS = [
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

const refuse = (detail: string, report: ReadonlyArray<string> = [detail]) =>
  new MoveToT3Refusal({ detail, report });
const isRefusal = Schema.is(MoveToT3Refusal);
/** Runs synchronous work, keeping a refusal and wrapping anything else. */
const attempt = <A>(run: () => A) =>
  Effect.try({
    try: run,
    catch: (cause) => (isRefusal(cause) ? cause : new MoveToT3Failed({ cause })),
  });

export interface StockProbe {
  /** Ready once `/` answers 200 and the ledger is at 130; `detail` describes progress before that. */
  readonly started: Effect.Effect<{ readonly ready: boolean; readonly detail?: string }>;
  readonly settlement: Effect.Effect<
    { readonly settled: number; readonly pendingScripts: number },
    MoveToT3Refusal | MoveToT3Failed
  >;
  /** The first recovery check that still finds work, if any. */
  readonly outstanding: Effect.Effect<string | undefined, MoveToT3Refusal | MoveToT3Failed>;
}

/** Waits until stock has started and its start-up settlements have stopped changing. */
export const waitForStock = Effect.fn("moveToT3.waitForStock")(function* (
  probe: StockProbe,
  timing: FirstBootTiming,
  log: (line: string) => void = () => {},
) {
  const begun = yield* Clock.currentTimeMillis;
  let shown: string | undefined;
  for (;;) {
    const { ready, detail } = yield* probe.started;
    if (ready) break;
    if (detail !== undefined && detail !== shown) log(`  ${(shown = detail)}`);
    if ((yield* Clock.currentTimeMillis) - begun >= Duration.toMillis(timing.startWithin))
      return yield* refuse(
        `T3 Code v0.1.14 did not finish starting within ${Duration.format(timing.startWithin)}. The staging folder is kept; its first-boot.log shows how far it got.`,
        ["First boot: engine did not start in time"],
      );
    yield* Effect.sleep(timing.poll);
  }
  const ready = yield* Clock.currentTimeMillis;
  log("T3 Code is running; waiting for its start-up settlements to finish.");
  let last = yield* probe.settlement;
  let changed = ready;
  let reported = ready;
  let shownSettled = 0;
  let blocked: string | undefined;
  for (;;) {
    const now = yield* Clock.currentTimeMillis;
    if (
      last.pendingScripts === 0 &&
      now - changed >= Duration.toMillis(timing.stableFor) &&
      now - ready >= Duration.toMillis(timing.settleAtLeast)
    ) {
      blocked = yield* probe.outstanding;
      if (blocked === undefined) return last;
    }
    if (now - ready >= Duration.toMillis(timing.settleWithin))
      return yield* refuse(
        blocked === undefined
          ? `T3 Code v0.1.14 was still settling threads after ${Duration.format(timing.settleWithin)}. The staging folder is kept for diagnosis.`
          : `T3 Code v0.1.14 still had unfinished work (${blocked}) after ${Duration.format(timing.settleWithin)}. The staging folder is kept for diagnosis.`,
        [
          blocked === undefined
            ? "First boot: settlements did not stabilise"
            : `First boot: recovery check ${blocked} outstanding`,
        ],
      );
    if (
      now - reported >= Duration.toMillis(timing.progressEvery) &&
      last.settled !== shownSettled
    ) {
      reported = now;
      log(`  ${(shownSettled = last.settled)} threads settled so far.`);
    }
    yield* Effect.sleep(timing.poll);
    const next = yield* probe.settlement;
    if (next.settled !== last.settled || next.pendingScripts !== last.pendingScripts)
      changed = yield* Clock.currentTimeMillis;
    last = next;
  }
});

const openReadOnly = <A>(dbPath: string, read: (db: NodeSqlite.DatabaseSync) => A) => {
  const db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true, timeout: 5000 });
  try {
    return read(db);
  } finally {
    db.close();
  }
};
const scalar = (db: NodeSqlite.DatabaseSync, sql: string, ...params: number[]) =>
  Number(db.prepare(sql).get(...params)?.n);

const HISTORY_TABLES = [
  ["projects", "projection_projects", "project_id"],
  ["threads", "orchestration_v2_projection_threads", "thread_id"],
  ["messages", "orchestration_v2_projection_messages", "message_id"],
  ["turnItems", "orchestration_v2_projection_turn_items", "turn_item_id"],
] as const;

/**
 * Compares row identities between styal's snapshot and the booted home in both directions.
 * Stock may drop only the messages and turn items of threads deleted before the move.
 */
export function historyDifferences(staged: string, snapshot: string) {
  return openReadOnly(staged, (db) => {
    db.prepare("ATTACH DATABASE ? AS snapshot").run(snapshot);
    const problems: string[] = [];
    const counts: Record<string, number> = {};
    for (const [name, table, key] of HISTORY_TABLES) {
      counts[name] = scalar(db, `SELECT count(*) AS n FROM main.${table}`);
      const ofLiveThread =
        name === "messages" || name === "turnItems"
          ? `AND coalesce((SELECT h.deleted_at FROM snapshot.orchestration_v2_projection_threads h WHERE h.thread_id = x.thread_id), '') = ''`
          : "";
      const lost = scalar(
        db,
        `SELECT count(*) AS n FROM snapshot.${table} x
          WHERE NOT EXISTS (SELECT 1 FROM main.${table} y WHERE y.${key} = x.${key}) ${ofLiveThread}`,
      );
      const added = scalar(
        db,
        `SELECT count(*) AS n FROM main.${table} y
          WHERE NOT EXISTS (SELECT 1 FROM snapshot.${table} x WHERE x.${key} = y.${key})`,
      );
      if (lost > 0) problems.push(`${table} lost rows that were not deleted history`);
      if (added > 0) problems.push(`${table} gained rows`);
    }
    return { problems, counts };
  });
}

/**
 * Settles the booted home after stock stopped, gracefully or not: folds any WAL a forced stop
 * left, removes any pairing first boot created, and checks it as strictly as before boot.
 */
function verifyStoppedHome(input: {
  readonly userdataDir: string;
  readonly snapshot: string;
  readonly log: (line: string) => void;
}) {
  const dbPath = NodePath.join(input.userdataDir, "statev2.sqlite");
  const db = new NodeSqlite.DatabaseSync(dbPath);
  try {
    const folded = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
    if (folded?.busy !== 0 || folded.log !== folded.checkpointed)
      throw refuse("The engine's write-ahead log could not be folded after it stopped.");
    if (db.prepare("PRAGMA quick_check(1)").get()?.quick_check !== "ok")
      throw refuse("The booted database failed SQLite's quick check.");
    const ledger = scalar(db, "SELECT max(migration_id) AS n FROM effect_sql_migrations");
    if (ledger !== STOCK_LEDGER)
      throw refuse(`T3 Code stopped at migration ${ledger}, not ${STOCK_LEDGER}.`);
    // Only first boot could have paired; the converter cleared every earlier session.
    db.exec("BEGIN IMMEDIATE; DELETE FROM auth_pairing_links; DELETE FROM auth_sessions; COMMIT");
    db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
  } finally {
    // Closing the only connection removes the WAL and index files.
    db.close();
  }
  checkStockHome(input.userdataDir, (table, rows) => input.log(`  Checked ${table}: ${rows} rows`));
  const { problems, counts } = historyDifferences(dbPath, input.snapshot);
  if (problems.length > 0)
    throw refuse(
      "T3 Code changed projects, threads or history on first boot in a way the move cannot explain. The staging folder is kept for diagnosis.",
      problems.map((problem) => `First boot: ${problem}`),
    );
  // The checks above leave a reader's WAL and index files behind; a writer's close removes them
  // once it has read the file.
  const writer = new NodeSqlite.DatabaseSync(dbPath);
  writer.exec("SELECT 1 FROM sqlite_master LIMIT 1");
  writer.close();
  return counts;
}

/**
 * Lines the pinned engine logs when it rejected the staged settings, when a settlement sweep
 * failed (so an unchanged count proves nothing), or when its PATH probe fell back to the
 * person's own login shell and with it every tool on the machine.
 */
const BOOT_LOG_PROBLEMS = [
  [/failed to parse settings\.json/i, "engine rejected the staged settings"],
  [/failed to materialize settings secrets/i, "engine rejected the protected values"],
  [/automatic thread settlement sweep failed/, "settlement sweep failed"],
  [/automatic thread settlement skipped/, "a thread's settlement failed"],
  [/Failed to read PATH from (slow )?login shell/, "PATH probe left the private shell"],
] as const;
const SHUTDOWN_COMPLETE = "V2 orchestration shutdown reconciliation completed";

export const bootLogProblems = (log: string): string[] =>
  BOOT_LOG_PROBLEMS.filter(([pattern]) => pattern.test(log)).map(([, label]) => label);

/**
 * Stock reads PATH from `$SHELL -ilc` before it starts, which would bring back every tool on the
 * machine. This stand-in answers in stock's framing with the private PATH it was given.
 */
const LOGIN_SHELL = `#!/bin/sh
printf '__T3CODE_ENV_PATH_START__\\n%s\\n__T3CODE_ENV_PATH_END__\\n' "$PATH"
`;

/**
 * An environment that holds nothing of the person's: a PATH whose one folder is empty, so stock
 * finds no git, gh, PowerShell or provider CLI; a home and app-data folders inside the staging
 * folder and a private temporary folder; analytics, tracing and the resource monitor off; and
 * stock's own service-launcher context, which skips pairing and allows a graceful stop.
 */
export function engineEnvironment(input: {
  readonly platform: NodeJS.Platform;
  readonly stageDir: string;
  readonly tmpDir: string;
  readonly systemRoot: string | undefined;
}) {
  const home = NodePath.join(input.stageDir, "first-boot-home");
  const env: Record<string, string> = {
    HOME: home,
    PATH: NodePath.join(home, "bin"),
    TMPDIR: input.tmpDir,
    T3CODE_TELEMETRY_ENABLED: "false",
    DO_NOT_TRACK: "1",
    T3CODE_OTEL_SDK_DISABLED: "true",
    // An existing folder, which stock cannot run, so it gives up on the monitor.
    T3CODE_RESOURCE_MONITOR_PATH: NodePath.join(home, "no-resource-monitor"),
    T3CODE_PORT_DISCOVERY: "0",
    T3CODE_FEATURE_FLAGS: "",
    // Node copies this from the parent into any child environment that lacks the key.
    NODE_V8_COVERAGE: "",
    // Its WebSocket library otherwise looks for optional native modules in every folder above
    // the engine, up to the person's home, and would load what it found.
    WS_NO_BUFFER_UTIL: "1",
    WS_NO_UTF_8_VALIDATE: "1",
    T3_SERVICE_LAUNCHER_CONTEXT: JSON.stringify({
      protocol: 4,
      childVersion: STOCK_ENGINE_VERSION,
    }),
  };
  if (input.platform === "win32")
    Object.assign(env, {
      USERPROFILE: home,
      APPDATA: NodePath.join(home, "AppData", "Roaming"),
      LOCALAPPDATA: NodePath.join(home, "AppData", "Local"),
      // libuv fills these in from the parent when a child environment lacks them.
      HOMEDRIVE: NodePath.win32.parse(home).root.replace(/\\$/u, ""),
      HOMEPATH: home.slice(NodePath.win32.parse(home).root.replace(/\\$/u, "").length),
      TEMP: input.tmpDir,
      TMP: input.tmpDir,
      // Without it a bare `git` is looked for first in the working folder, the person's
      // repository. Stock's Claude SDK also sets it, but only once that module has loaded.
      NoDefaultCurrentDirectoryInExePath: "1",
      // Windows networking does not start without it.
      ...(input.systemRoot ? { SystemRoot: input.systemRoot } : {}),
    });
  else env.SHELL = NodePath.join(home, "login-shell");
  return env;
}

/**
 * Proves, before stock starts, that its PATH probe will get the private PATH back. A PATH that a
 * separator splits, or a stand-in shell that cannot run (a staging folder on a noexec mount),
 * would let stock fall back to the person's own login shell and find git and provider CLIs.
 */
export function checkPrivatePath(env: Readonly<Record<string, string>>, platform: NodeJS.Platform) {
  const path = env.PATH!;
  if (path.includes(platform === "win32" ? ";" : ":"))
    throw refuse(
      `The T3 Code home's path contains "${platform === "win32" ? ";" : ":"}", which would let T3 Code reach tools outside the move. Choose another with --t3-home.`,
      ["T3 Code home path contains a PATH separator"],
    );
  if (platform === "win32") return;
  let output = "";
  try {
    output = NodeChildProcess.execFileSync(env.SHELL!, ["-ilc", "true"], {
      env,
      encoding: "utf8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    // Reported below.
  }
  if (output !== `__T3CODE_ENV_PATH_START__\n${path}\n__T3CODE_ENV_PATH_END__\n`)
    throw refuse(
      "The move could not run its private shell inside the staging folder (is it on a drive that does not allow running programs?), so T3 Code would see your own tools. Choose another --t3-home.",
      ["Private login shell did not run"],
    );
}

type JsonRecord = Record<string, unknown>;
const record = (value: unknown): JsonRecord =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : {};

/**
 * Settings for first boot only. Every provider instance, stock's defaults included, is named and
 * disabled with nothing that points at a real home or binary; settle scripts stay off; and no
 * cleanup or workflow can start.
 */
export function bootSettings(staged: JsonRecord) {
  let settleScripts = 0;
  const withoutSettle = (scripts: unknown) =>
    Array.isArray(scripts)
      ? scripts.map((script) => {
          if (record(script).runOnSettle !== true) return script;
          settleScripts += 1;
          return { ...record(script), runOnSettle: false };
        })
      : scripts;
  const instances: Record<string, JsonRecord> = {};
  for (const id of STOCK_DEFAULT_PROVIDER_IDS) instances[id] = { driver: id, enabled: false };
  for (const [id, instance] of Object.entries(record(staged.providerInstances)))
    instances[id] = { driver: record(instance).driver, enabled: false };
  const settings: JsonRecord = {
    ...staged,
    worktreeCleanup: null,
    workflowsEnabled: false,
    defaultProjectScripts: withoutSettle(staged.defaultProjectScripts),
    providerInstances: instances,
    projectSettingsOverrides: Object.fromEntries(
      Object.entries(record(staged.projectSettingsOverrides)).map(([id, overrides]) => {
        const { providerInstances: _, ...rest } = record(overrides);
        return [
          id,
          "defaultProjectScripts" in rest
            ? { ...rest, defaultProjectScripts: withoutSettle(rest.defaultProjectScripts) }
            : rest,
        ];
      }),
    ),
  };
  return { settings, settleScripts };
}

/** Writes beside `path` and renames, so `path` holds either its old or its complete new bytes. */
export const writeFileAtomically = Effect.fn("moveToT3.writeFileAtomically")(function* (
  path: string,
  content: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const partial = `${path}.${NodeCrypto.randomUUID()}.partial`;
  yield* fs.writeFileString(partial, content, { flag: "wx", mode: 0o600 }).pipe(
    Effect.andThen(fs.rename(partial, path)),
    Effect.onError(() => Effect.ignore(fs.remove(partial, { force: true }))),
  );
});

/**
 * Runs `use` with the boot-only settings in place and puts the checked bytes back afterwards,
 * however `use` ends. Fails unless the file then holds exactly those bytes.
 */
export const withBootSettings = Effect.fn("moveToT3.withBootSettings")(function* <A, E, R>(
  settingsPath: string,
  use: (staged: string) => Effect.Effect<A, E, R>,
  /** False while stock may still be running: its settings then stay the boot-only ones. */
  mayRestore: () => boolean = () => true,
) {
  const fs = yield* FileSystem.FileSystem;
  const staged = yield* fs.readFileString(settingsPath);
  const restored = yield* Effect.exit(
    Effect.acquireUseRelease(
      writeFileAtomically(
        settingsPath,
        JSON.stringify(bootSettings(JSON.parse(staged)).settings, null, 2) + "\n",
      ),
      () => use(staged),
      (): Effect.Effect<
        void,
        PlatformError.PlatformError | MoveToT3Refusal,
        FileSystem.FileSystem
      > =>
        mayRestore()
          ? writeFileAtomically(settingsPath, staged)
          : Effect.fail(
              refuse(
                "T3 Code could not be confirmed stopped, so the staging copy keeps its boot-only settings. End any T3 Code process still using the staging folder before retrying.",
                ["First boot: engine not confirmed stopped"],
              ),
            ),
    ),
  );
  const result = yield* restored;
  if ((yield* fs.readFileString(settingsPath)) !== staged)
    return yield* refuse("The checked settings could not be restored after first boot.", [
      "First boot: settings not restored",
    ]);
  return result;
});

const digestFiles = (dir: string) =>
  new Map(
    (NodeFS.existsSync(dir) ? NodeFS.readdirSync(dir) : []).map((name) => [
      name,
      NodeCrypto.createHash("sha256")
        .update(NodeFS.readFileSync(NodePath.join(dir, name)))
        .digest("hex"),
    ]),
  );

const hasExited = (child: NodeChildProcess.ChildProcess) =>
  child.exitCode !== null || child.signalCode !== null;
const exitOf = (child: NodeChildProcess.ChildProcess) =>
  Effect.callback<void>((resume) => {
    const done = () => resume(Effect.void);
    if (hasExited(child)) return done();
    child.once("exit", done);
    return Effect.sync(() => child.off("exit", done));
  });

/**
 * Ends the engine's process tree, found only from the id captured at spawn: its process group on
 * macOS and Linux, `taskkill /T` from that id on Windows.
 */
const killTree = (
  child: NodeChildProcess.ChildProcess,
  platform: NodeJS.Platform,
  systemRoot: string | undefined,
) =>
  platform === "win32"
    ? Effect.callback<void, MoveToT3Failed>((resume) => {
        NodeChildProcess.execFile(
          NodePath.win32.join(systemRoot ?? "C:\\Windows", "System32", "taskkill.exe"),
          ["/pid", String(child.pid), "/T", "/F"],
          { windowsHide: true, timeout: Duration.toMillis(FIRST_BOOT_TIMING.exitWithin) },
          // 128: no such process, which the exit wait below then confirms.
          (error) =>
            resume(
              error === null || error.code === 128
                ? Effect.void
                : Effect.fail(new MoveToT3Failed({ cause: error })),
            ),
        );
      })
    : attempt(() => {
        try {
          process.kill(-child.pid!, "SIGKILL");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
        }
      });

type StopOutcome = "graceful" | "forced";

/**
 * Asks the engine to stop as stock's own service launcher does, the one graceful stop Windows
 * has, and forces its tree down after `within`. Fails unless the exit is confirmed.
 */
const stopEngine = Effect.fn("moveToT3.stopEngine")(function* (
  child: NodeChildProcess.ChildProcess,
  input: {
    readonly timing: FirstBootTiming;
    readonly forced: boolean;
    readonly platform: NodeJS.Platform;
    readonly systemRoot: string | undefined;
  },
) {
  if (!input.forced && child.connected) {
    // A closed channel means the engine is already exiting.
    yield* Effect.sync(() => child.send({ type: "stop" })).pipe(
      Effect.catchDefect(() => Effect.void),
    );
    if (Option.isSome(yield* exitOf(child).pipe(Effect.timeoutOption(input.timing.stopWithin))))
      return "graceful" satisfies StopOutcome;
  }
  // One deadline for the kill and the exit it should cause, so a hung `taskkill` counts too.
  const confirmed = yield* killTree(child, input.platform, input.systemRoot).pipe(
    Effect.andThen(exitOf(child)),
    Effect.timeoutOption(input.timing.exitWithin),
  );
  if (Option.isNone(confirmed))
    return yield* refuse(
      `T3 Code (process ${child.pid}) did not stop. It runs only on the staging copy; end that process before retrying.`,
      ["First boot: engine did not stop"],
    );
  return "forced" satisfies StopOutcome;
});

/**
 * Starts the guard, then the engine under it, and waits until the guard watches the engine. The
 * guard runs before the engine exists, so no moment leaves the engine unguarded; with no engine
 * started, it ends with the scope. Closing the scope stops the engine, and only a confirmed stop
 * releases the guard; otherwise `state.confirmed` turns false.
 */
export const startGuardedEngine = Effect.fn("moveToT3.startGuardedEngine")(function* (input: {
  readonly platform: NodeJS.Platform;
  readonly systemRoot: string | undefined;
  readonly executable: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly env: Record<string, string>;
  readonly logPath: string;
  readonly stopInput: Parameters<typeof stopEngine>[1];
  /** Stops the engine; tests replace it to see a stop that cannot be confirmed. */
  readonly stop?: typeof stopEngine;
  readonly state: { confirmed: boolean };
  /** Lets tests see the guard. */
  readonly onGuard?: (guard: ParentGuard) => void;
}) {
  let engineStarted = false;
  const guard = yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: () => startParentGuard({ platform: input.platform, systemRoot: input.systemRoot }),
      catch: (cause) =>
        refuse(
          `The move could not start its guard process (${cause instanceof Error ? cause.message : String(cause)}), so T3 Code was not started.`,
          ["First boot: guard did not start"],
        ),
    }),
    (guard) => Effect.sync(() => engineStarted || guard.abandon()),
  );
  input.onGuard?.(guard);
  const engine = yield* Effect.acquireRelease(
    Effect.callback<NodeChildProcess.ChildProcess, MoveToT3Failed>((resume) => {
      try {
        const output = NodeFS.openSync(input.logPath, "wx", 0o600);
        const child = guard.spawnEngine(input.executable, input.args, {
          cwd: input.cwd,
          env: input.env,
          stdio: ["ignore", output, output, "ipc"],
          windowsHide: true,
        });
        NodeFS.closeSync(output);
        child.once("spawn", () => {
          engineStarted = true;
          resume(Effect.succeed(child));
        });
        child.once("error", (cause) => resume(Effect.fail(new MoveToT3Failed({ cause }))));
      } catch (cause) {
        resume(Effect.fail(new MoveToT3Failed({ cause })));
      }
    }).pipe(Effect.map((child) => ({ child, stopped: undefined as StopOutcome | undefined }))),
    // A failure or interrupt while it runs still stops it, gracefully where it can.
    (engine) =>
      (engine.stopped === undefined
        ? (input.stop ?? stopEngine)(engine.child, input.stopInput)
        : Effect.succeed(engine.stopped)
      ).pipe(
        Effect.match({
          onSuccess: () => guard.disarm(),
          onFailure: () => {
            input.state.confirmed = false;
          },
        }),
      ),
  );
  yield* Effect.tryPromise({
    try: () => guard.arm(engine.child.pid!),
    catch: () =>
      refuse("The move's guard process did not take charge of T3 Code, so it was stopped.", [
        "First boot: guard did not arm",
      ]),
  });
  return { engine, guard };
});

/**
 * Waits for stock to be ready while watching the guard and the engine. Whichever settles first
 * decides, failures included: the guard ending or the engine exiting first fails the boot.
 */
export const superviseUntilReady = <A, E>(input: {
  readonly ready: Effect.Effect<A, E>;
  readonly guardLost: Effect.Effect<void>;
  readonly engineExited: Effect.Effect<void>;
  readonly exitCode: () => unknown;
}) =>
  Effect.raceAllFirst([
    input.ready,
    input.guardLost.pipe(
      Effect.andThen(
        Effect.fail(
          refuse("The move's guard process ended while T3 Code ran, so it was stopped.", [
            "First boot: guard ended early",
          ]),
        ),
      ),
    ),
    input.engineExited.pipe(
      Effect.andThen(
        Effect.failSync(() =>
          refuse(
            `T3 Code v0.1.14 exited during first boot (code ${String(input.exitCode())}). The staging folder is kept for diagnosis.`,
            ["First boot: engine exited before it was stopped"],
          ),
        ),
      ),
    ),
  ]);

/**
 * Where stock v0.1.14 reads an administrator's policy. It is read on every start, cannot be
 * redirected, and can lock settings such as pulling or cleaning up repositories over the staged
 * ones, so first boot does not start while one exists.
 */
export const findStockManagedPolicy = Effect.fn("moveToT3.findStockManagedPolicy")(function* (
  platform: NodeJS.Platform,
) {
  const fs = yield* FileSystem.FileSystem;
  const files =
    platform === "darwin"
      ? [
          "/Library/Application Support/T3Code/policy.json",
          "/Library/Managed Preferences/com.t3tools.t3code.plist",
        ]
      : platform === "win32"
        ? ["C:\\Program Files\\T3Code\\policy.json"]
        : ["/etc/t3code/policy.json"];
  for (const file of files) if (yield* fs.exists(file)) return file;
  if (platform !== "win32") return undefined;
  const key = "SOFTWARE\\Policies\\T3Tools\\T3Code";
  const found = yield* (yield* WindowsRegistry).readMachineKey(key);
  return found === undefined ? undefined : `HKLM\\${key}`;
});

/**
 * The folders stock reads on its first start, by project: each project's root, thread worktrees
 * and checkpoint folders. Stock only reads them, but reading one on a network share contacts
 * that server as the person.
 */
function storedFolders(db: NodeSqlite.DatabaseSync) {
  return db
    .prepare(
      `SELECT p.project_id AS project, p.title AS title, p.workspace_root AS path FROM projection_projects p
       UNION SELECT t.project_id, p.title, json_extract(t.payload_json, '$.worktreePath')
         FROM orchestration_v2_projection_threads t LEFT JOIN projection_projects p USING (project_id)
       UNION SELECT t.project_id, p.title, json_extract(s.payload_json, '$.cwd')
         FROM orchestration_v2_projection_checkpoint_scopes s
         JOIN orchestration_v2_projection_threads t USING (thread_id)
         LEFT JOIN projection_projects p USING (project_id)`,
    )
    .all()
    .flatMap((row) =>
      typeof row.path === "string" && row.path.length > 0
        ? [
            {
              project: String(row.project),
              title: String(row.title ?? row.project),
              path: row.path,
            },
          ]
        : [],
    );
}

/**
 * What the person is told before the boot about projects on network drives, which only the
 * terminal shows. Detection is best effort, and a failed probe is said too.
 */
export function networkWarning(network: {
  readonly titles: ReadonlyArray<string>;
  readonly complete: boolean;
}) {
  const reads =
    "While T3 Code checks your data it reads project folders, which for one on a network drive contacts that server as you. It changes nothing in them and runs no programs there.";
  if (!network.complete && network.titles.length === 0)
    return `The move could not tell which of your projects are on network drives. ${reads}`;
  if (network.titles.length === 0) return undefined;
  // One line per title, with anything that could break the line shown escaped.
  const shown = network.titles.map(
    (title) =>
      `  ${title.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/gu, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`)}`,
  );
  return [
    `${network.titles.length} ${network.titles.length === 1 ? "project is" : "projects are"} on a network drive, as far as the system says:`,
    ...shown,
    ...(network.complete
      ? []
      : ["The move could not tell whether your other projects are on network drives."]),
    reads,
  ].join("\n");
}

export const STAGE_COMPLETE_FILE = "stage-complete.json";

/**
 * Starts the pinned stock engine once on the staged home so it runs its own migrations and
 * start-up work, stops it, and verifies the result. Publishes `stage-complete.json` only when all
 * of that passed.
 */
export const firstBootStock = Effect.fn("moveToT3.firstBootStock")(
  function* (input: {
    readonly stageDir: string;
    readonly archive: string;
    readonly asset: StockEngineAsset;
    readonly platform: NodeJS.Platform;
    readonly environment: Readonly<Record<string, string | undefined>>;
    readonly protectedValues: number;
    readonly timing?: FirstBootTiming;
    /** Skips the stop message, as a crash would; lets tests cover the forced path. */
    readonly forcedStop?: boolean;
    /** Which stored folders live on another machine; tests stand in for a real share. */
    readonly findNetworkPaths?: typeof findNetworkPaths;
    /** Stops the engine; tests replace it to see a stop that cannot be confirmed. */
    readonly stop?: typeof stopEngine;
    readonly log: (line: string) => void;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const http = yield* HttpClient.HttpClient;
    const net = yield* NetService.NetService;
    const { stageDir, log, platform } = input;
    const systemRoot = input.environment.SystemRoot;
    const timing = input.timing ?? FIRST_BOOT_TIMING;
    const userdataDir = NodePath.join(stageDir, "userdata");
    const dbPath = NodePath.join(userdataDir, "statev2.sqlite");
    const settingsPath = NodePath.join(userdataDir, "settings.json");
    const secretsDir = NodePath.join(userdataDir, "secrets");
    const logPath = NodePath.join(stageDir, "first-boot.log");

    const executable = yield* unpackStockEngine({
      archive: input.archive,
      asset: input.asset,
      into: NodePath.join(stageDir, "engine"),
      platform,
      environment: input.environment,
    });
    // Short, so stock's sockets fit, and private; removed once the engine has stopped.
    // Stock's longest socket, `<tmp>/effect-proxy-XXXXXX/socket`, must fit Unix's 103 bytes;
    // otherwise it falls back to the shared /tmp.
    const fits = (dir: string) =>
      Buffer.byteLength(dir) + "/styal-move-XXXXXX/effect-proxy-XXXXXX/socket".length <= 103;
    const tmpParent = platform === "win32" || fits(NodeOS.tmpdir()) ? NodeOS.tmpdir() : "/tmp";
    if (!fits(tmpParent) && platform !== "win32")
      return yield* refuse("No temporary folder with a short enough path is available.", [
        "First boot: temporary folder path too long",
      ]);
    // Removed only once the engine is confirmed stopped; it may still be using it otherwise.
    const engineState = { confirmed: true };
    const tmpDir = yield* Effect.acquireRelease(
      fs.makeTempDirectory({ directory: tmpParent, prefix: "styal-move-" }),
      (dir) =>
        engineState.confirmed
          ? Effect.ignore(fs.remove(dir, { recursive: true }))
          : Effect.sync(() => log(`Kept its temporary folder, which it may still use: ${dir}`)),
    );
    const env = engineEnvironment({ platform, stageDir, tmpDir, systemRoot });
    for (const dir of [env.HOME, env.PATH, env.T3CODE_RESOURCE_MONITOR_PATH])
      yield* fs.makeDirectory(dir!, { recursive: true, mode: 0o700 });
    for (const dir of [env.APPDATA, env.LOCALAPPDATA])
      if (dir) yield* fs.makeDirectory(dir, { recursive: true, mode: 0o700 });
    if (env.SHELL) yield* fs.writeFileString(env.SHELL, LOGIN_SHELL, { mode: 0o700 });
    yield* attempt(() => checkPrivatePath(env, platform));

    const prebootHead = yield* attempt(() =>
      openReadOnly(dbPath, (db) =>
        scalar(db, "SELECT coalesce(max(sequence), 0) AS n FROM orchestration_events"),
      ),
    );
    const secretsBefore = yield* attempt(() => digestFiles(secretsDir));
    // Moving such projects is the person's choice; they are told, and the move continues.
    const network = yield* attempt(() => {
      const folders = openReadOnly(dbPath, storedFolders);
      const found = (input.findNetworkPaths ?? findNetworkPaths)(
        folders.map((folder) => folder.path),
        platform,
      );
      const remote = new Set(found.paths);
      const titles = new Map(
        folders
          .filter((folder) => remote.has(folder.path))
          .map((folder) => [folder.project, folder.title]),
      );
      return { titles: [...titles.values()], complete: found.complete };
    });
    const warning = networkWarning(network);
    if (warning !== undefined) log(warning);
    const onNetwork = network.titles;
    const port = yield* net.reserveLoopbackPort("127.0.0.1");
    const origin = `http://127.0.0.1:${port}`;
    const probe: StockProbe = {
      started: http.execute(HttpClientRequest.get(`${origin}/`)).pipe(
        Effect.flatMap((response) =>
          response.status === 200
            ? Effect.succeed({
                ready:
                  openReadOnly(dbPath, (db) =>
                    scalar(db, "SELECT max(migration_id) AS n FROM effect_sql_migrations"),
                  ) === STOCK_LEDGER,
              })
            : // Stock answers 503 with its migration progress while it upgrades the database.
              response.json.pipe(
                Effect.map((body) => {
                  const migration = record(record(body).migration);
                  return {
                    ready: false,
                    detail:
                      typeof migration.current === "number"
                        ? `Upgrading the database (${migration.current} of ${String(migration.total)}).`
                        : "Starting T3 Code.",
                  };
                }),
              ),
        ),
        Effect.timeout("5 seconds"),
        Effect.orElseSucceed(() => ({ ready: false })),
        Effect.catchDefect(() => Effect.succeed({ ready: false })),
      ),
      settlement: attempt(() =>
        openReadOnly(dbPath, (db) => ({
          settled: scalar(
            db,
            "SELECT count(*) AS n FROM orchestration_events WHERE sequence > ? AND event_type = 'thread.settled'",
            prebootHead,
          ),
          pendingScripts: scalar(db, "SELECT count(*) AS n FROM pending_settle_scripts"),
        })),
      ),
      outstanding: attempt(() => openReadOnly(dbPath, firstOutstandingRecovery)),
    };
    const stopInput = { timing, forced: input.forcedStop === true, platform, systemRoot };

    const boot = yield* withBootSettings(
      settingsPath,
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const started = yield* Clock.currentTimeMillis;
            const { engine, guard } = yield* startGuardedEngine({
              platform,
              systemRoot,
              executable,
              args: [
                "serve",
                "--base-dir",
                stageDir,
                "--host",
                "127.0.0.1",
                "--port",
                String(port),
              ],
              cwd: env.HOME!,
              env,
              logPath,
              stopInput,
              state: engineState,
              ...(input.stop ? { stop: input.stop } : {}),
            });
            const pid = engine.child.pid!;
            log(`Started T3 Code v${STOCK_ENGINE_VERSION} as process ${pid} on ${origin}.`);
            const settled = yield* superviseUntilReady({
              ready: waitForStock(probe, timing, log),
              guardLost: Effect.promise(() => guard.lost),
              engineExited: exitOf(engine.child),
              exitCode: () => engine.child.exitCode ?? engine.child.signalCode,
            });
            if (hasExited(engine.child))
              return yield* refuse(
                "T3 Code v0.1.14 exited on its own before it was asked to stop. The staging folder is kept for diagnosis.",
                ["First boot: engine exited before it was stopped"],
              );
            const ready = yield* Clock.currentTimeMillis;
            log(
              `T3 Code started and settled ${settled.settled} threads in ${Math.round((ready - started) / 1000)} s.`,
            );
            engine.stopped = yield* (input.stop ?? stopEngine)(engine.child, stopInput);
            // Watched until the stop was confirmed: a guard that ended first left stock unguarded.
            if (guard.ended())
              return yield* refuse(
                "The move's guard process ended while T3 Code ran. The staging folder is kept for diagnosis.",
                ["First boot: guard ended early"],
              );
            log(`Stopped process ${pid} (${engine.stopped}).`);
            return { pid, stop: engine.stopped, settled: settled.settled };
          }),
        ),
      () => engineState.confirmed,
    );

    const bootLog = yield* fs.readFileString(logPath);
    const problems = bootLogProblems(bootLog);
    if (boot.stop === "graceful" && !bootLog.includes(SHUTDOWN_COMPLETE))
      problems.push("engine exited without finishing its shutdown");
    if (problems.length > 0)
      return yield* refuse(
        `T3 Code v0.1.14 reported a problem during first boot (${problems.join("; ")}). The staging folder is kept for diagnosis; its first-boot.log is private, as it can name your projects.`,
        problems.map((problem) => `First boot: ${problem}`),
      );
    if (boot.stop === "forced")
      log("T3 Code was stopped without its own shutdown; checking its data as after a crash.");
    const secretsAfter = yield* attempt(() => digestFiles(secretsDir));
    if ([...secretsBefore].some(([name, digest]) => secretsAfter.get(name) !== digest))
      return yield* refuse("A protected value changed during first boot.", [
        "First boot: protected value changed",
      ]);

    log("Checking the upgraded copy.");
    const counts = yield* attempt(() =>
      verifyStoppedHome({
        userdataDir,
        snapshot: NodePath.join(stageDir, "snapshot", "statev2.sqlite"),
        log,
      }),
    );
    const marker = {
      engine: STOCK_ENGINE_VERSION,
      ledger: STOCK_LEDGER,
      stop: boot.stop,
      threadsSettledAtFirstBoot: boot.settled,
      projectsOnNetworkDrives: onNetwork.length,
      networkDetectionComplete: network.complete,
      counts,
      protectedValues: input.protectedValues,
    };
    yield* writeFileAtomically(
      NodePath.join(stageDir, STAGE_COMPLETE_FILE),
      JSON.stringify(marker, null, 2) + "\n",
    );
    return { userdataDir, ...marker };
  },
  Effect.scoped,
  (effect, input) =>
    effect.pipe(
      Effect.tapError((error) =>
        Effect.sync(() => {
          const lines = isRefusal(error) ? error.report : [`Failed: ${error._tag}`];
          try {
            NodeFS.writeFileSync(
              NodePath.join(input.stageDir, "move-report.txt"),
              ["styal move-to-t3 --stage-only stopped at step: first boot", ...lines].join("\n") +
                "\n",
              { flag: "wx", mode: 0o600 },
            );
          } catch {
            // A full disk must not hide the error that stopped first boot.
          }
        }),
      ),
    ),
);
