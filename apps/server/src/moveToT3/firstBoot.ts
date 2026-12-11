// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics globalJsonInEffect:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { WindowsRegistry } from "@t3tools/shared/managedPolicyFile";
import * as NetService from "@t3tools/shared/Net";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest } from "effect/http";

import { STOCK_ENGINE_VERSION, type StockEngineAsset, unpackStockEngine } from "./engine.ts";
import { checkStockHome, firstOutstandingRecovery } from "./gate.ts";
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
};
export type FirstBootTiming = typeof FIRST_BOOT_TIMING;

const refuse = (detail: string, report: ReadonlyArray<string> = [detail]) =>
  new MoveToT3Refusal({ detail, report });
const isRefusal = Schema.is(MoveToT3Refusal);
/** Runs synchronous SQLite work, keeping a refusal and wrapping anything else. */
const attempt = <A>(run: () => A) =>
  Effect.try({
    try: run,
    catch: (cause) => (isRefusal(cause) ? cause : new MoveToT3Failed({ cause })),
  });

export interface StockProbe {
  /** HTTP 200 on `/` and the migration ledger at 130. */
  readonly started: Effect.Effect<boolean>;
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
) {
  const begun = yield* Clock.currentTimeMillis;
  while (!(yield* probe.started)) {
    if ((yield* Clock.currentTimeMillis) - begun >= Duration.toMillis(timing.startWithin))
      return yield* refuse(
        `T3 Code v0.1.14 did not finish starting within ${Duration.format(timing.startWithin)}. The staging folder is kept; its first-boot.log shows how far it got.`,
        ["First boot: engine did not start in time"],
      );
    yield* Effect.sleep(timing.poll);
  }
  const ready = yield* Clock.currentTimeMillis;
  let last = yield* probe.settlement;
  let changed = ready;
  let blocked: string | undefined;
  for (;;) {
    const now = yield* Clock.currentTimeMillis;
    if (
      last.pendingScripts === 0 &&
      now - changed >= Duration.toMillis(timing.stableFor) &&
      now - ready >= Duration.toMillis(timing.settleAtLeast)
    ) {
      blocked = yield* probe.outstanding;
      if (blocked === undefined) return;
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

const HEADLINE_TABLES = [
  ["projects", "projection_projects", "project_id"],
  ["threads", "orchestration_v2_projection_threads", "thread_id"],
  ["messages", "orchestration_v2_projection_messages", "message_id"],
  ["turnItems", "orchestration_v2_projection_turn_items", "turn_item_id"],
] as const;
const headlineCounts = (db: NodeSqlite.DatabaseSync, schema = "main") =>
  Object.fromEntries(
    HEADLINE_TABLES.map(([name, table]) => [
      name,
      scalar(db, `SELECT count(*) AS n FROM ${schema}.${table}`),
    ]),
  );

/**
 * Stock drops the messages and turn items of deleted threads. Anything else lost or added
 * between the styal snapshot and the booted home stops the move.
 */
function unexplainedDifferences(staged: string, snapshot: string) {
  return openReadOnly(staged, (db) => {
    db.prepare("ATTACH DATABASE ? AS snapshot").run(snapshot);
    const before = headlineCounts(db, "snapshot");
    const after = headlineCounts(db);
    const problems: string[] = [];
    for (const [name, table, key] of HEADLINE_TABLES) {
      if (before[name] === after[name]) continue;
      if (name === "projects" || name === "threads") {
        problems.push(`${table} count changed`);
        continue;
      }
      const lost = scalar(
        db,
        `SELECT count(*) AS n FROM snapshot.${table} x
          LEFT JOIN snapshot.orchestration_v2_projection_threads h USING(thread_id)
          WHERE coalesce(h.deleted_at, '') = '' AND NOT EXISTS (SELECT 1 FROM main.${table} y WHERE y.${key} = x.${key})`,
      );
      const added = scalar(
        db,
        `SELECT count(*) AS n FROM main.${table} y WHERE NOT EXISTS (SELECT 1 FROM snapshot.${table} x WHERE x.${key} = y.${key})`,
      );
      if (lost > 0) problems.push(`${table} lost rows of live threads`);
      if (added > 0) problems.push(`${table} gained rows`);
    }
    return { problems, counts: after };
  });
}

/**
 * Settles the booted home after stock stopped, gracefully or not: folds any WAL a forced stop
 * left, removes any pairing first boot created, and checks it as strictly as before boot.
 */
function verifyStoppedHome(input: { readonly userdataDir: string; readonly snapshot: string }) {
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
  checkStockHome(input.userdataDir, () => {});
  const { problems, counts } = unexplainedDifferences(dbPath, input.snapshot);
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

/** Stock lines that mean it rejected the staged settings or protected values. */
const SETTINGS_FAILURES = [
  /failed to parse settings\.json/i,
  /failed to materialize settings secrets/i,
];
const SHUTDOWN_COMPLETE = "V2 orchestration shutdown reconciliation completed";

/**
 * Stock reads PATH from `$SHELL -ilc` before it starts, which would bring back every tool on the
 * machine. This stand-in answers in stock's framing with the private PATH it was given.
 */
const LOGIN_SHELL = `#!/bin/sh
printf '__T3CODE_ENV_PATH_START__\\n%s\\n__T3CODE_ENV_PATH_END__\\n' "$PATH"
`;

/**
 * An environment that holds nothing of the person's: a PATH with nothing on it, so stock finds no
 * git, gh, PowerShell or provider CLI and never touches real repositories or provider homes; a home,
 * temp and app-data folders inside the staging folder; analytics, tracing and the resource monitor
 * off; and stock's own service-launcher context, which skips pairing and allows a graceful stop.
 */
function engineEnvironment(input: {
  readonly platform: NodeJS.Platform;
  readonly stageDir: string;
  readonly systemRoot: string | undefined;
}) {
  const home = NodePath.join(input.stageDir, "first-boot-home");
  // Short: stock keeps a Unix socket under it, and those paths stop at 103 bytes.
  const tmp = NodePath.join(input.stageDir, "tmp");
  const env: Record<string, string> = {
    HOME: home,
    PATH: NodePath.join(home, "bin"),
    TMPDIR: tmp,
    T3CODE_TELEMETRY_ENABLED: "false",
    DO_NOT_TRACK: "1",
    T3CODE_OTEL_SDK_DISABLED: "true",
    // An existing folder, which stock cannot run, so it gives up on the monitor.
    T3CODE_RESOURCE_MONITOR_PATH: NodePath.join(home, "no-resource-monitor"),
    T3CODE_PORT_DISCOVERY: "0",
    T3CODE_FEATURE_FLAGS: "",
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
      TEMP: tmp,
      TMP: tmp,
      // Windows networking does not start without it.
      ...(input.systemRoot ? { SystemRoot: input.systemRoot } : {}),
    });
  else env.SHELL = NodePath.join(home, "login-shell");
  return env;
}

type JsonRecord = Record<string, unknown>;
const record = (value: unknown): JsonRecord =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : {};

/**
 * Settings for first boot only. Provider instances keep their ids but nothing that points at a
 * real home or binary, settle scripts stay off, and no cleanup or workflow can start.
 */
function bootSettings(staged: JsonRecord) {
  let settleScripts = 0;
  const withoutSettle = (scripts: unknown) =>
    Array.isArray(scripts)
      ? scripts.map((script) => {
          if (record(script).runOnSettle !== true) return script;
          settleScripts += 1;
          return { ...record(script), runOnSettle: false };
        })
      : scripts;
  const settings: JsonRecord = {
    ...staged,
    worktreeCleanup: null,
    workflowsEnabled: false,
    defaultProjectScripts: withoutSettle(staged.defaultProjectScripts),
    providerInstances: Object.fromEntries(
      Object.entries(record(staged.providerInstances)).map(([id, instance]) => [
        id,
        { driver: record(instance).driver, enabled: false },
      ]),
    ),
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

const hasExited = (child: NodeChildProcess.ChildProcess) =>
  child.exitCode !== null || child.signalCode !== null;
const exitOf = (child: NodeChildProcess.ChildProcess) =>
  Effect.callback<number | null>((resume) => {
    const done = () => resume(Effect.succeed(child.exitCode));
    if (hasExited(child)) return done();
    child.once("exit", done);
    return Effect.sync(() => child.off("exit", done));
  });

/**
 * Ends what is left of the engine's process tree, found only from the id captured at spawn: its
 * process group on macOS and Linux, `taskkill /T` from that id on Windows.
 */
const killTree = (
  child: NodeChildProcess.ChildProcess,
  platform: NodeJS.Platform,
  systemRoot: string | undefined,
) =>
  platform === "win32"
    ? hasExited(child)
      ? Effect.void
      : Effect.callback<void>((resume) => {
          NodeChildProcess.execFile(
            NodePath.join(systemRoot ?? "C:\\Windows", "System32", "taskkill.exe"),
            ["/pid", String(child.pid), "/T", "/F"],
            { windowsHide: true },
            () => resume(Effect.void),
          );
        })
    : Effect.sync(() => {
        try {
          process.kill(-child.pid!, "SIGKILL");
        } catch {
          // The group is already gone.
        }
      });

/**
 * Asks the engine to stop as stock's own service launcher does, the one graceful stop Windows
 * has, and forces its tree down after `within`. Safe to call again once it has stopped.
 */
const stopEngine = Effect.fn("moveToT3.stopEngine")(function* (
  child: NodeChildProcess.ChildProcess,
  input: {
    readonly within: Duration.Duration;
    readonly forced: boolean;
    readonly platform: NodeJS.Platform;
    readonly systemRoot: string | undefined;
  },
) {
  if (!input.forced && !hasExited(child) && child.connected) {
    // A closed channel means the engine is already exiting.
    yield* Effect.sync(() => child.send({ type: "stop" })).pipe(
      Effect.catchDefect(() => Effect.void),
    );
    yield* exitOf(child).pipe(Effect.timeoutOption(input.within));
  }
  yield* killTree(child, input.platform, input.systemRoot);
  return yield* exitOf(child);
});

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

export const STAGE_COMPLETE_FILE = "stage-complete.json";

/**
 * Starts the pinned stock engine once on the staged home so it runs its own migrations and
 * start-up work, stops it, and verifies the result. Writes `stage-complete.json` only when all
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
    const logPath = NodePath.join(stageDir, "first-boot.log");

    const executable = yield* unpackStockEngine({
      archive: input.archive,
      asset: input.asset,
      into: NodePath.join(stageDir, "engine"),
      platform,
      environment: input.environment,
    });
    const env = engineEnvironment({ platform, stageDir, systemRoot });
    for (const dir of [env.HOME, env.PATH, env.TMPDIR, env.T3CODE_RESOURCE_MONITOR_PATH])
      yield* fs.makeDirectory(dir!, { recursive: true, mode: 0o700 });
    for (const dir of [env.APPDATA, env.LOCALAPPDATA])
      if (dir) yield* fs.makeDirectory(dir, { recursive: true, mode: 0o700 });
    if (env.SHELL) yield* fs.writeFileString(env.SHELL, LOGIN_SHELL, { mode: 0o700 });

    const prebootHead = yield* attempt(() =>
      openReadOnly(dbPath, (db) =>
        scalar(db, "SELECT coalesce(max(sequence), 0) AS n FROM orchestration_events"),
      ),
    );
    const stagedSettings = yield* fs.readFileString(settingsPath);
    const boot = bootSettings(JSON.parse(stagedSettings));
    yield* fs.writeFileString(settingsPath, JSON.stringify(boot.settings, null, 2) + "\n");
    if (boot.settleScripts > 0)
      log(`Settle scripts stay off during first boot (${boot.settleScripts}).`);
    // Stock may also rewrite settings while it runs; the checked bytes are what moves.
    const restoreSettings = fs.writeFileString(settingsPath, stagedSettings);

    const port = yield* net.reserveLoopbackPort("127.0.0.1");
    const origin = `http://127.0.0.1:${port}`;
    const probe: StockProbe = {
      started: http.execute(HttpClientRequest.get(`${origin}/`)).pipe(
        Effect.timeout("5 seconds"),
        Effect.map(
          (response) =>
            response.status === 200 &&
            openReadOnly(dbPath, (db) =>
              scalar(db, "SELECT max(migration_id) AS n FROM effect_sql_migrations"),
            ) === STOCK_LEDGER,
        ),
        Effect.orElseSucceed(() => false),
        Effect.catchDefect(() => Effect.succeed(false)),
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
    const stop = {
      within: timing.stopWithin,
      forced: input.forcedStop === true,
      platform,
      systemRoot,
    };

    const stopped = yield* Effect.scoped(
      Effect.gen(function* () {
        const started = yield* Clock.currentTimeMillis;
        const engine = yield* Effect.acquireRelease(
          Effect.callback<NodeChildProcess.ChildProcess, MoveToT3Failed>((resume) => {
            const output = NodeFS.openSync(logPath, "wx", 0o600);
            const child = NodeChildProcess.spawn(
              executable,
              ["serve", "--base-dir", stageDir, "--host", "127.0.0.1", "--port", String(port)],
              {
                cwd: env.HOME,
                env,
                stdio: ["ignore", output, output, "ipc"],
                // Its own process group, so the whole tree can be ended from the captured id.
                detached: platform !== "win32",
                windowsHide: true,
              },
            );
            NodeFS.closeSync(output);
            child.once("spawn", () => resume(Effect.succeed(child)));
            child.once("error", (cause) => resume(Effect.fail(new MoveToT3Failed({ cause }))));
          }),
          // A failure while it runs still stops it, gracefully where it can.
          (child) => stopEngine(child, stop),
        );
        const pid = engine.pid!;
        log(`Started T3 Code v${STOCK_ENGINE_VERSION} as process ${pid} on ${origin}.`);
        yield* Effect.raceFirst(
          waitForStock(probe, timing),
          exitOf(engine).pipe(
            Effect.flatMap((code) =>
              Effect.fail(
                refuse(
                  `T3 Code v0.1.14 exited during first boot (code ${code}). The staging folder and its first-boot.log are kept for diagnosis.`,
                  [`First boot: engine exited with code ${code}`],
                ),
              ),
            ),
          ),
        );
        const ready = yield* Clock.currentTimeMillis;
        log(`T3 Code started and settled in ${Math.round((ready - started) / 1000)} s.`);
        const code = yield* stopEngine(engine, stop);
        log(`Stopped process ${pid} (exit ${code ?? engine.signalCode}).`);
        return { pid };
      }),
    ).pipe(Effect.ensuring(Effect.ignore(restoreSettings)));

    const bootLog = yield* fs.readFileString(logPath);
    if (SETTINGS_FAILURES.some((pattern) => pattern.test(bootLog)))
      return yield* refuse(
        "T3 Code v0.1.14 rejected the staged settings or protected values on first boot. The staging folder is kept for diagnosis.",
        ["First boot: engine rejected settings or protected values"],
      );
    // A forced stop skips stock's shutdown; folding its write-ahead log below makes up for it.
    const graceful = bootLog.includes(SHUTDOWN_COMPLETE);
    log(
      graceful
        ? "T3 Code finished its own shutdown."
        : `Process ${stopped.pid} was stopped without T3 Code's shutdown; checking its data as after a crash.`,
    );

    const counts = yield* attempt(() =>
      verifyStoppedHome({
        userdataDir,
        snapshot: NodePath.join(stageDir, "snapshot", "statev2.sqlite"),
      }),
    );
    log(`Verified after first boot: ${JSON.stringify(counts)}`);
    yield* fs.writeFileString(
      NodePath.join(stageDir, STAGE_COMPLETE_FILE),
      JSON.stringify(
        { engine: STOCK_ENGINE_VERSION, counts, protectedValues: input.protectedValues },
        null,
        2,
      ) + "\n",
      { flag: "wx", mode: 0o600 },
    );
    return { userdataDir, counts, graceful };
  },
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
