// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics globalJsonInEffect:off
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { expect, vi } from "vite-plus/test";

import { MoveToT3Failed, runMoveToT3Stage } from "../cli/moveToT3.ts";
import * as NodeServices from "../nodeServices.ts";
import { runAllMigrations } from "../persistence/ForkMigrations.ts";
import * as ServerOwnership from "../serverOwnership.ts";
import { SECRET_REDACTED } from "../settingsSecrets.ts";
import { MoveToT3Refusal } from "./refusal.ts";
import { stageMoveToT3 } from "./stage.ts";

const at = "2026-01-01T00:00:00.000Z";
const isRefusal = Schema.is(MoveToT3Refusal);

const tempRoot = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  return { path: yield* fs.makeTempDirectoryScoped({ prefix: "move-to-t3-" }) };
});

// A synthetic styal home whose database has styal's real schema and ledgers 1–86 and 1–16.
const makeHome = Effect.fn("makeHome")(function* (root: string) {
  const styalHome = NodePath.join(root, "styal");
  const userdata = NodePath.join(styalHome, "userdata");
  NodeFS.mkdirSync(userdata, { recursive: true });
  const dbPath = NodePath.join(userdata, "statev2.sqlite");
  yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // Fixture speed only: migrating without fsync takes milliseconds instead of seconds.
    yield* sql`PRAGMA journal_mode=WAL`;
    yield* sql`PRAGMA synchronous=OFF`;
    yield* runAllMigrations();
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
  const seed = (statements: string) => {
    const db = new NodeSqlite.DatabaseSync(dbPath);
    try {
      db.exec(statements);
    } finally {
      db.close();
    }
  };
  return { styalHome, userdata, dbPath, t3Home: NodePath.join(root, "t3"), seed };
});
type Home = Effect.Success<ReturnType<typeof makeHome>>;

const json = (value: unknown) => JSON.stringify(value).replaceAll("'", "''");
const project = (id: string, title: string, scripts: unknown[] = []) =>
  `INSERT INTO projection_projects(project_id,title,workspace_root,scripts_json,created_at,updated_at)
   VALUES ('${id}','${title}','/work/${id}','${json(scripts)}','${at}','${at}');`;
const thread = (id: string, title: string, payload: unknown = {}) =>
  `INSERT INTO orchestration_v2_projection_threads(thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
   VALUES ('${id}','p1','${title}','codex','full-access','default','${at}','${at}','${json(payload)}');`;
const run = (id: string, threadId: string, status: string) =>
  `INSERT INTO orchestration_v2_projection_runs(run_id,thread_id,ordinal,provider,status,requested_at,payload_json)
   VALUES ('${id}','${threadId}',1,'codex','${status}','${at}','{}');`;
const event = (sequence: number, kind: string, stream: string, type: string, payload: unknown) =>
  `INSERT INTO orchestration_events(sequence,event_id,aggregate_kind,stream_id,stream_version,event_type,occurred_at,actor_kind,payload_json,metadata_json,application_event_version)
   VALUES (${sequence},'event-${sequence}','${kind}','${stream}',${sequence},'${type}','${at}','system','${json(payload)}','{}',2);`;
const schedule = (title: string, status: string) =>
  `INSERT INTO scheduled_tasks(task_id,title,prompt,enabled,schedule_json,project_id,workspace_strategy_json,model_selection_json,runtime_mode,interaction_mode,created_by,creation_source,created_at,updated_at,next_run_at,last_run_status,run_count)
   VALUES ('task-1','${title}','Synthetic prompt',1,'{}','p1','{}','{}','full-access','default','user','app','${at}','${at}','${at}','${status}',0);`;
const runtimeRequest = (status: string, payload: unknown = {}) =>
  `INSERT INTO orchestration_v2_projection_runtime_requests(runtime_request_id,thread_id,node_id,kind,status,created_at,payload_json)
   VALUES ('rr1','t1','n1','permission','${status}','${at}','${json(payload)}');`;
const turnItem = (id: string, runId: string | null, type: string, status: string) =>
  `INSERT INTO orchestration_v2_projection_turn_items(turn_item_id,thread_id,run_id,ordinal,type,status,updated_at,payload_json)
   VALUES ('${id}','t1',${runId === null ? "NULL" : `'${runId}'`},1,'${type}','${status}','${at}','{}');`;
const slot = (kind: string, ...parts: string[]) =>
  `provider-${kind}-${parts.map((part) => Buffer.from(part).toString("base64url")).join("-")}.bin`;

function treeDigest(root: string) {
  const digests: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true })) {
      const path = NodePath.join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile())
        digests[NodePath.relative(root, path)] = NodeCrypto.createHash("sha256")
          .update(NodeFS.readFileSync(path))
          .digest("hex");
    }
  };
  walk(root);
  return digests;
}

const stage = (home: Home, options: { readonly allowSettleScripts?: boolean } = {}) =>
  Effect.flatMap(HostProcess.Platform, (platform) =>
    Effect.tryPromise({
      try: () =>
        stageMoveToT3({
          styalHome: home.styalHome,
          otherStyalHomes: [],
          t3Home: home.t3Home,
          allowSettleScripts: options.allowSettleScripts ?? false,
          rehearsal: false,
          attempt: "attempt",
          platform,
          log: () => {},
        }),
      catch: (cause) => (isRefusal(cause) ? cause : new MoveToT3Failed({ cause })),
    }),
  );

const stageDir = (home: Home) => NodePath.join(home.t3Home, ".styal-move", "attempt");

const refusal = (staging: ReturnType<typeof stage>) =>
  Effect.flip(staging).pipe(Effect.filterOrElse(isRefusal, (error) => Effect.die(error)));

const query = (path: string, sql: string) => {
  const db = new NodeSqlite.DatabaseSync(path, { readOnly: true });
  try {
    return db.prepare(sql).all();
  } finally {
    db.close();
  }
};
const payloads = (path: string, sql: string) =>
  query(path, sql).map((row) => JSON.parse(String(row.payload_json)));

describe("stageMoveToT3", () => {
  it.effect(
    "stages a converted home with settings, secrets and files, leaving styal untouched",
    () =>
      Effect.gen(function* () {
        const root = yield* tempRoot;
        const home = yield* makeHome(root.path);
        const watch = { state: "watching" };
        home.seed(
          project("p1", "Fixture project", [
            { id: "a", name: "Deploy", command: "true", icon: "deploy" },
            { id: "b", name: "Lint", command: "true", icon: "lint" },
          ]) +
            event(1, "project", "p1", "project.created", {
              projectId: "p1",
              title: "Fixture project",
              scripts: [{ id: "a", name: "Deploy", command: "true", icon: "database" }],
            }) +
            thread("t1", "Fixture thread", {
              pullRequests: [{ number: 1, watch }],
              limitRecovery: { autoResume: true },
            }) +
            run("r1", "t1", "completed") +
            runtimeRequest("resolved", { responseCapability: { type: "server" } }) +
            event(2, "thread", "t1", "runtime-request.updated", {
              responseCapability: { type: "server" },
            }) +
            event(3, "thread", "t1", "provider-thread.updated", {
              pendingBackgroundTasks: [
                { id: "one", command: { input: "npm run dev", owner: "x" } },
                { id: "two", command: { owner: "y" } },
                { id: "three", command: "plain" },
              ],
            }) +
            `INSERT INTO orchestration_v2_projection_provider_threads(provider_thread_id,thread_id,provider,status,updated_at,payload_json)
         VALUES ('pt1','t1','codex','active','${at}','{"status":"active","pendingBackgroundTasks":[{"id":"one"}]}');` +
            schedule("Nightly fixture", "succeeded") +
            `INSERT INTO auth_sessions(session_id,subject,scopes,method,issued_at,expires_at)
         VALUES ('s1','owner','[]','pairing','${at}','${at}');`,
        );
        const env = { name: "OPENAI_API_KEY", value: "", sensitive: true, valueRedacted: true };
        NodeFS.writeFileSync(
          NodePath.join(home.userdata, "settings.json"),
          JSON.stringify({
            providerInstances: {
              "codex-work": { driver: "codex", environment: [env, { name: "PLAIN", value: "1" }] },
              gravity: { driver: "antigravity", config: { apiKey: SECRET_REDACTED } },
            },
            defaultProjectScripts: [{ id: "s", name: "Setup", command: "true", icon: "deploy" }],
            projectSettingsFolded: true,
            projectSettingsOverrides: {
              p1: { defaultThreadEnvMode: "worktree", defaultAutoPull: true },
            },
            projectCoordinatorsEnabled: true,
          }),
        );
        const secrets = NodePath.join(home.userdata, "secrets");
        NodeFS.mkdirSync(secrets);
        const envSlot = slot("env", "codex-work", "OPENAI_API_KEY");
        const configSlot = slot("config", "gravity", "antigravity", "apiKey");
        NodeFS.writeFileSync(NodePath.join(secrets, envSlot), "synthetic-env");
        NodeFS.writeFileSync(NodePath.join(secrets, configSlot), "synthetic-config");
        NodeFS.writeFileSync(NodePath.join(secrets, "unrelated.bin"), "not carried");
        NodeFS.mkdirSync(NodePath.join(home.userdata, "attachments", "t1"), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(home.userdata, "attachments", "t1", "image.png"), "png");
        const shadow = NodePath.join(home.userdata, "providers", "codex", "work", "shadow");
        NodeFS.mkdirSync(shadow, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(shadow, "auth.json"), "{}");
        const shared = NodePath.join(root.path, "shared-codex");
        NodeFS.mkdirSync(shared);
        NodeFS.symlinkSync(shared, NodePath.join(shadow, "skills"), "junction");
        const before = treeDigest(home.styalHome);

        const { userdataDir } = yield* stage(home);

        expect(treeDigest(home.styalHome)).toEqual(before);
        const db = NodePath.join(userdataDir, "statev2.sqlite");
        const [scripts] = query(db, "SELECT scripts_json FROM projection_projects").map((row) =>
          JSON.parse(String(row.scripts_json)),
        );
        expect(scripts.map((script: { icon: string }) => script.icon)).toEqual(["play", "lint"]);
        const events = payloads(
          db,
          "SELECT payload_json FROM orchestration_events ORDER BY sequence",
        );
        expect(events[0].scripts[0].icon).toBe("play");
        expect(events[1].responseCapability.type).toBe("not_resumable");
        expect(events[2].pendingBackgroundTasks).toEqual([
          { id: "one", command: "npm run dev" },
          { id: "two" },
          { id: "three", command: "plain" },
        ]);
        const [request] = payloads(
          db,
          "SELECT payload_json FROM orchestration_v2_projection_runtime_requests",
        );
        expect(request.responseCapability.type).toBe("not_resumable");
        expect(
          query(
            db,
            "SELECT status, payload_json FROM orchestration_v2_projection_provider_threads",
          ),
        ).toEqual([
          { status: "idle", payload_json: '{"status":"idle","pendingBackgroundTasks":[]}' },
        ]);
        const [threadPayload] = payloads(
          db,
          "SELECT payload_json FROM orchestration_v2_projection_threads",
        );
        expect(threadPayload.pullRequests).toEqual([{ number: 1, endedWatch: watch }]);
        expect(threadPayload.limitRecovery.autoResume).toBe(false);
        expect(query(db, "SELECT enabled, next_run_at FROM scheduled_tasks")).toEqual([
          { enabled: 0, next_run_at: null },
        ]);
        const inventory = NodePath.join(stageDir(home), "schedules-before-stock.json");
        expect(JSON.parse(NodeFS.readFileSync(inventory, "utf8"))).toEqual([
          { task_id: "task-1", title: "Nightly fixture", enabled: 1, next_run_at: at },
        ]);
        expect(query(db, "SELECT count(*) AS n FROM auth_sessions")).toEqual([{ n: 0 }]);
        expect(
          query(
            db,
            "SELECT name FROM sqlite_master WHERE name IN ('yngatech_sql_migrations','hardware_leases')",
          ),
        ).toEqual([]);

        const settingsPath = NodePath.join(userdataDir, "settings.json");
        const settings = JSON.parse(NodeFS.readFileSync(settingsPath, "utf8"));
        expect(settings).toMatchObject({
          projectSettingsFolded: true,
          defaultAutoPull: false,
          autoResumeLimitedThreads: false,
        });
        expect(settings.providerInstances.gravity.config.apiKey).toBe(SECRET_REDACTED);
        expect(settings.defaultProjectScripts[0].icon).toBe("play");
        expect(settings.projectSettingsOverrides).toEqual({
          p1: { defaultThreadEnvMode: "worktree" },
        });
        expect(settings.projectCoordinatorsEnabled).toBeUndefined();
        const stagedSecrets = NodePath.join(userdataDir, "secrets");
        expect(NodeFS.readdirSync(stagedSecrets).toSorted()).toEqual(
          [configSlot, envSlot].toSorted(),
        );
        expect(NodeFS.readFileSync(NodePath.join(stagedSecrets, envSlot), "utf8")).toBe(
          "synthetic-env",
        );
        if ((yield* HostProcess.Platform) !== "win32")
          expect(NodeFS.statSync(settingsPath).mode & 0o777).toBe(0o600);
        expect(
          NodeFS.readFileSync(NodePath.join(userdataDir, "attachments", "t1", "image.png"), "utf8"),
        ).toBe("png");
        const copiedShadow = NodePath.join(userdataDir, "providers", "codex", "work", "shadow");
        expect(NodeFS.readFileSync(NodePath.join(copiedShadow, "auth.json"), "utf8")).toBe("{}");
        expect(NodeFS.realpathSync(NodePath.join(copiedShadow, "skills"))).toBe(
          NodeFS.realpathSync(shared),
        );
        expect(NodeFS.existsSync(NodePath.join(stageDir(home), "move-report.txt"))).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    {
      name: "running turn",
      seed: Array.from(
        { length: 12 },
        (_, i) => thread(`t${i}`, `Busy thread ${i}`) + run(`r${i}`, `t${i}`, "running"),
      ).join(""),
      label: "orchestration_v2_projection_runs: 12 threads",
    },
    {
      name: "unanswered approval",
      seed: thread("t1", "Busy thread") + runtimeRequest("pending"),
      label: "orchestration_v2_projection_runtime_requests: 1 threads",
    },
    {
      name: "queued message",
      seed: thread("t1", "Busy thread") + turnItem("q1", null, "user_message", "pending"),
      label: "orchestration_v2_projection_turn_items: 1 threads",
    },
    {
      name: "background command still running",
      seed:
        thread("t1", "Busy thread") +
        run("r1", "t1", "completed") +
        turnItem("c1", "r1", "command_execution", "running"),
      label: "Background command on a finished run: 1 threads",
    },
    {
      name: "running scheduled task",
      seed: schedule("Busy thread", "running"),
      label: "scheduled_tasks: 1 threads",
    },
    {
      name: "unfinished history import",
      seed: `INSERT INTO projection_threads(thread_id,project_id,title,created_at,updated_at)
        VALUES ('v1','p1','Busy thread','${at}','${at}');`,
      label: "Unimported V1 thread: 1 threads",
    },
    {
      name: "migration ledger other than 86 / 16",
      seed: "DELETE FROM effect_sql_migrations WHERE migration_id=86;",
      label: "Unexpected migration ledger effect_sql_migrations",
    },
  ])("refuses a $name and writes a value-free report", ({ seed, label }) =>
    Effect.gen(function* () {
      const root = yield* tempRoot;
      const home = yield* makeHome(root.path);
      home.seed(project("p1", "Fixture project") + seed);
      const before = treeDigest(home.styalHome);

      const error = yield* refusal(stage(home));

      if (seed.includes("Busy thread")) {
        expect(error.detail).toContain("Busy thread");
        expect(error.detail.match(/Busy thread/g)?.length).toBeLessThanOrEqual(10);
      }
      const report = NodeFS.readFileSync(NodePath.join(stageDir(home), "move-report.txt"), "utf8");
      expect(report).toContain("stopped at step: convert");
      expect(report).toContain(label);
      expect(report).not.toContain("Busy thread");
      expect(NodeFS.existsSync(NodePath.join(stageDir(home), "schedules-before-stock.json"))).toBe(
        false,
      );
      expect(treeDigest(home.styalHome)).toEqual(before);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps committed rows that exist only in the WAL of a killed server", () =>
    Effect.gen(function* () {
      const root = yield* tempRoot;
      const home = yield* makeHome(root.path);
      // Like `taskkill /F` on Windows: the writer dies without checkpointing.
      const writer = NodeChildProcess.spawnSync(process.execPath, [
        "-e",
        `const db = new (require("node:sqlite").DatabaseSync)(process.argv[1]);
       db.exec("PRAGMA wal_autocheckpoint=0");
       db.exec(${JSON.stringify(project("wal", "Only in the WAL"))});
       process.kill(process.pid, "SIGKILL");`,
        home.dbPath,
      ]);
      expect(writer.status).not.toBe(0);
      expect(NodeFS.statSync(`${home.dbPath}-wal`).size).toBeGreaterThan(0);
      const before = treeDigest(home.styalHome);

      const { userdataDir } = yield* stage(home);

      expect(treeDigest(home.styalHome)).toEqual(before);
      const staged = NodePath.join(userdataDir, "statev2.sqlite");
      expect(query(staged, "SELECT title FROM projection_projects")).toEqual([
        { title: "Only in the WAL" },
      ]);
      const snapshotWal = NodePath.join(stageDir(home), "snapshot", "statev2.sqlite-wal");
      expect(NodeFS.statSync(snapshotWal, { throwIfNoEntry: false })?.size ?? 0).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("requires confirmation for scripts stock runs when it settles threads", () =>
    Effect.gen(function* () {
      const root = yield* tempRoot;
      const home = yield* makeHome(root.path);
      home.seed(project("p1", "Fixture project"));
      const clean = { id: "c", name: "Clean", command: "true", runOnSettle: true };
      NodeFS.writeFileSync(
        NodePath.join(home.userdata, "settings.json"),
        JSON.stringify({
          projectSettingsFolded: true,
          projectSettingsOverrides: { p1: { defaultProjectScripts: [clean] } },
        }),
      );

      const error = yield* refusal(stage(home));
      expect(error.detail).toContain("Fixture project: Clean");
      expect(error.report).toEqual([
        "Unconfirmed settle script at projectSettingsOverrides.p1.defaultProjectScripts[0].runOnSettle",
      ]);
      expect(NodeFS.existsSync(NodePath.join(stageDir(home), "userdata"))).toBe(false);

      NodeFS.rmSync(stageDir(home), { recursive: true });
      yield* stage(home, { allowSettleScripts: true });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses a protected provider value missing from the secret store", () =>
    Effect.gen(function* () {
      const root = yield* tempRoot;
      const home = yield* makeHome(root.path);
      const token = { name: "API_TOKEN", value: "", sensitive: true, valueRedacted: true };
      NodeFS.writeFileSync(
        NodePath.join(home.userdata, "settings.json"),
        JSON.stringify({
          providerInstances: { claude: { driver: "claudeAgent", environment: [token] } },
        }),
      );

      const error = yield* refusal(stage(home));
      expect(error.report).toEqual([
        "Missing protected value at providerInstances.claude.environment.API_TOKEN",
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses a T3 Code home inside a styal home, including through a link", () =>
    Effect.gen(function* () {
      const root = yield* tempRoot;
      const home = yield* makeHome(root.path);
      const link = NodePath.join(root.path, "alias");
      NodeFS.symlinkSync(home.styalHome, link, "junction");
      for (const t3Home of [NodePath.join(home.styalHome, "t3"), NodePath.join(link, "t3")]) {
        yield* refusal(stage({ ...home, t3Home }));
        expect(NodeFS.existsSync(NodePath.join(home.styalHome, "t3"))).toBe(false);
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("runMoveToT3Stage", () => {
  const runCli = (root: string, styalHome: string) =>
    runMoveToT3Stage({
      baseDir: Option.some(styalHome),
      t3Home: Option.some(NodePath.join(root, "t3")),
      allowSettleScripts: false,
      rehearsal: false,
    }).pipe(
      Effect.provideService(HostProcess.HomeDirectory, root),
      Effect.provideService(HostProcess.Environment, {}),
      Effect.exit,
    );

  it.effect("stages only while no styal server holds the home", () =>
    Effect.gen(function* () {
      const root = yield* tempRoot;
      using _log = vi.spyOn(console, "log").mockImplementation(() => {});
      const home = yield* makeHome(root.path);

      const held = yield* Effect.scoped(
        ServerOwnership.holdOwnershipLock(home.userdata).pipe(
          Effect.andThen(runCli(root.path, home.styalHome)),
        ),
      );
      expect(Exit.isFailure(held) && String(held.cause)).toContain("styal is running");
      expect(NodeFS.existsSync(NodePath.join(root.path, "t3"))).toBe(false);

      expect(Exit.isSuccess(yield* runCli(root.path, home.styalHome))).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
