// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics globalJsonInEffect:off
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { describe, it } from "@effect/vitest";
import { ThreadId, TurnItemId, type ManagedPolicyDocument } from "@t3tools/contracts";
import { WindowsRegistry } from "@t3tools/shared/managedPolicyFile";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { FetchHttpClient } from "effect/http";
import * as SqlClient from "effect/sql/SqlClient";
import { expect, vi } from "vite-plus/test";

import { runMoveToT3Stage } from "../cli/moveToT3.ts";
import * as Positions from "../orchestration-v2/TurnItemPositionStore.ts";
import * as NodeServices from "../nodeServices.ts";
import { runAllMigrations } from "../persistence/ForkMigrations.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerOwnership from "../serverOwnership.ts";
import { SECRET_REDACTED } from "../settingsSecrets.ts";
import { MoveToT3Failed, MoveToT3Refusal } from "./refusal.ts";
import { previewHistory } from "./includeHistory.ts";
import { checkStockHome } from "./gate.ts";
import { desktopHistory, desktopMoveReadiness, stageMoveToT3 } from "./stage.ts";

vi.mock("node:fs", async (importOriginal) => ({ ...(await importOriginal<typeof NodeFS>()) }));

const at = "2026-01-01T00:00:00.000Z";
const isRefusal = Schema.is(MoveToT3Refusal);

const tempRoot = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  return { path: yield* fs.makeTempDirectoryScoped({ prefix: "move-to-t3-" }) };
});

/**
 * A synthetic styal home as a current release leaves it after a clean start and quit: styal's
 * real schema at ledgers 1–86 and 1–16, old-history passes finished, settings folded, a lock file.
 */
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
  seed(
    ["legacy-activity-references", "legacy-plans-reasoning-imported", "legacy-tool-items-rederived"]
      .map((name) => marker(name))
      .join(""),
  );
  const writeSettings = (settings: unknown) =>
    NodeFS.writeFileSync(
      NodePath.join(userdata, "settings.json"),
      typeof settings === "string" ? settings : JSON.stringify(settings),
    );
  writeSettings({ projectSettingsFolded: true });
  NodeFS.writeFileSync(NodePath.join(userdata, "server-owner.sqlite"), "");
  return { styalHome, userdata, dbPath, t3Home: NodePath.join(root, "t3"), seed, writeSettings };
});
type Home = Effect.Success<ReturnType<typeof makeHome>>;

const json = (value: unknown) => JSON.stringify(value).replaceAll("'", "''");
const marker = (name: string) =>
  `INSERT INTO orchestration_v2_projection_metadata(projection_name,schema_version,last_sequence,updated_at)
   VALUES ('${name}',1,0,'${at}');`;
const project = (id: string, title: string, scripts: unknown[] = []) =>
  `INSERT INTO projection_projects(project_id,title,workspace_root,scripts_json,created_at,updated_at)
   VALUES ('${id}','${title}','/work/${id}','${json(scripts)}','${at}','${at}');`;
const thread = (id: string, title: string, payload: unknown = {}) =>
  `INSERT INTO orchestration_v2_projection_threads(thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
   VALUES ('${id}','p1','${title}','codex','full-access','default','${at}','${at}','${json(payload)}');`;
const run = (id: string, threadId: string, status: string) => {
  const payload = {
    id,
    threadId,
    ordinal: 1,
    providerInstanceId: "codex",
    modelSelection: { instanceId: "codex", model: "sample" },
    providerThreadId: null,
    userMessageId: "m1",
    rootNodeId: null,
    activeAttemptId: null,
    status,
    requestedAt: at,
    startedAt: null,
    completedAt: at,
    checkpointId: null,
    contextHandoffId: null,
  };
  return `INSERT INTO orchestration_v2_projection_runs(run_id,thread_id,ordinal,provider,status,requested_at,payload_json)
   VALUES ('${id}','${threadId}',1,'codex','${status}','${at}','${json(payload)}');`;
};
const event = (sequence: number, kind: string, stream: string, type: string, payload: unknown) =>
  `INSERT INTO orchestration_events(sequence,event_id,aggregate_kind,stream_id,stream_version,event_type,occurred_at,actor_kind,payload_json,metadata_json,application_event_version)
   VALUES (${sequence},'event-${sequence}','${kind}','${stream}',${sequence},'${type}','${at}','system','${json(payload)}','{}',2);`;
const schedule = (title: string, status: string) =>
  `INSERT INTO scheduled_tasks(task_id,title,prompt,enabled,schedule_json,project_id,workspace_strategy_json,model_selection_json,runtime_mode,interaction_mode,created_by,creation_source,created_at,updated_at,next_run_at,last_run_status,run_count)
   VALUES ('task-1','${title}','Synthetic prompt',1,'{"type":"interval","everyMs":60000}','p1','{"type":"root"}','{"instanceId":"codex","model":"sample"}','full-access','default','user','web','${at}','${at}','${at}','${status}',0);`;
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
      else if (entry.isSymbolicLink())
        digests[NodePath.relative(root, path)] = NodeFS.readlinkSync(path);
    }
  };
  walk(root);
  return digests;
}

const stage = (
  home: Home,
  options: {
    readonly historyToken?: string;
    readonly allowSettleScripts?: boolean;
    readonly t3Home?: string;
    readonly log?: (line: string) => void;
  } = {},
) =>
  Effect.flatMap(HostProcess.Platform, (platform) =>
    Effect.tryPromise({
      try: () =>
        stageMoveToT3({
          ...(options.historyToken ? { historyToken: options.historyToken } : {}),
          styalHome: home.styalHome,
          otherStyalHomes: [],
          t3Home: options.t3Home ?? home.t3Home,
          allowSettleScripts: options.allowSettleScripts ?? false,
          rehearsal: false,
          attempt: "attempt",
          platform,
          log: options.log ?? (() => {}),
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

// Like `taskkill /F` on Windows: the writer dies without checkpointing.
const killedWriter = (dbPath: string, statement: string) => {
  const writer = NodeChildProcess.spawnSync(process.execPath, [
    "-e",
    `const db = new (require("node:sqlite").DatabaseSync)(process.argv[1]);
     db.exec("PRAGMA wal_autocheckpoint=0");
     db.exec(${JSON.stringify(statement)});
     process.kill(process.pid, "SIGKILL");`,
    dbPath,
  ]);
  expect(writer.status).not.toBe(0);
};

describe("stageMoveToT3", () => {
  it.effect.each([
    "t3-code",
    "t3-code-v1",
    "legacy JPEG",
    "state-v2.sqlite",
    "system",
    "revert",
    "nested",
    "tools",
    "runless",
    "matched streaming",
    "order",
    "provider",
    "linked provider skills",
    "identical",
    "settings",
  ])("adds only missing %s conversations to the copy", (scenario) =>
    Effect.gen(function* () {
      const fixture = ["system", "revert", "settings", "legacy JPEG"].includes(scenario)
        ? "t3-code-v1"
        : scenario === "state-v2.sqlite" || scenario === "t3-code-v1"
          ? scenario
          : "t3-code";
      const home = yield* makeHome((yield* tempRoot).path);
      const dir = NodePath.join(home.t3Home, "userdata");
      NodeFS.cpSync(
        NodePath.join(
          import.meta.dirname,
          "../dataImport/testFixtures",
          fixture === "state-v2.sqlite" ? "t3-code" : fixture,
        ),
        dir,
        { recursive: true },
      );
      const db = new NodeSqlite.DatabaseSync(
        NodePath.join(
          dir,
          fixture === "state-v2.sqlite"
            ? fixture
            : fixture === "t3-code"
              ? "statev2.sqlite"
              : "state.sqlite",
        ),
      );
      db.exec(NodeFS.readFileSync(NodePath.join(dir, "state.sql"), "utf8"));
      if (fixture === "t3-code-v1")
        db.exec(
          "DROP TABLE pull_request_files_viewed; ALTER TABLE projection_threads DROP COLUMN auto_settle_disabled_at; DELETE FROM effect_sql_migrations WHERE migration_id>52",
        );
      if (fixture === "state-v2.sqlite") {
        db.exec(
          "PRAGMA journal_mode=WAL;UPDATE orchestration_v2_projection_threads SET deleted_at='hidden' WHERE thread_id='thread-archived'",
        );
      }
      if (scenario === "t3-code-v1")
        db.exec(
          "UPDATE projection_threads SET title='Renamed work' WHERE thread_id='thread-archived'; UPDATE projection_threads SET title='   ' WHERE thread_id='thread-empty'",
        );
      if (scenario === "system")
        db.exec(`UPDATE orchestration_events SET payload_json=json_set(payload_json,'$.role','system') WHERE json_extract(payload_json,'$.messageId')='fixture-message-12' AND event_type='thread.message-sent';
          UPDATE projection_thread_messages SET role='system' WHERE message_id='fixture-message-12';
          UPDATE projection_thread_messages SET created_at='${at}' WHERE thread_id='thread-settled';
          UPDATE orchestration_events SET payload_json=json_set(payload_json,'$.createdAt','${at}') WHERE stream_id='thread-settled' AND event_type='thread.message-sent';
          UPDATE orchestration_events SET sequence=-sequence WHERE sequence IN (57,60);
          UPDATE orchestration_events SET sequence=117+sequence WHERE sequence<0`);
      if (scenario === "revert") {
        db.exec(`INSERT INTO orchestration_events SELECT NULL,'revert',aggregate_kind,stream_id,stream_version+1,'thread.reverted',occurred_at,NULL,NULL,NULL,actor_kind,'{"threadId":"thread-completed","turnCount":0}','{}' FROM orchestration_events WHERE stream_id='thread-completed' ORDER BY sequence DESC LIMIT 1;
          DELETE FROM projection_thread_messages WHERE thread_id='thread-completed'`);
        const folder = NodePath.join(dir, "attachments");
        for (const name of NodeFS.readdirSync(folder))
          NodeFS.unlinkSync(NodePath.join(folder, name));
      }
      if (scenario === "settings")
        db.exec(
          "UPDATE projection_projects SET scripts_json='[42]';DELETE FROM orchestration_events WHERE aggregate_kind='project'",
        );
      if (scenario === "identical")
        NodeFS.cpSync(
          NodePath.join(dir, "attachments"),
          NodePath.join(home.userdata, "attachments"),
          { recursive: true },
        );
      if (scenario === "matched streaming") {
        const original = db
          .prepare(
            "SELECT payload_json FROM orchestration_v2_projection_threads WHERE thread_id='thread-completed'",
          )
          .get();
        home.seed(
          project("p1", "Existing") +
            thread("thread-completed", "Existing", {
              ...JSON.parse(String(original?.payload_json)),
              projectId: "p1",
              title: "Existing",
              activeProviderThreadId: null,
            }),
        );
        db.exec(`UPDATE orchestration_v2_projection_messages SET streaming=1,payload_json=json_set(payload_json,'$.streaming',json('true')) WHERE thread_id='thread-completed';
        UPDATE orchestration_v2_projection_turn_items SET status='running',payload_json=json_set(payload_json,'$.streaming',json('true'),'$.status','running') WHERE thread_id='thread-completed' AND type='assistant_message'`);
      }
      if (scenario === "runless")
        db.exec(
          "UPDATE orchestration_v2_projection_turn_items SET run_id=NULL,ordinal=ordinal-1000000,payload_json=json_set(payload_json,'$.runId',NULL,'$.ordinal',ordinal-1000000) WHERE thread_id='thread-completed' AND ordinal IN (1000001,1000002)",
        );
      if (scenario === "order")
        db.exec(
          "UPDATE orchestration_v2_projection_turn_items SET ordinal=1000000,payload_json=json_set(payload_json,'$.ordinal',1000000) WHERE thread_id='thread-completed' AND ordinal=1000002",
        );
      if (scenario === "provider")
        db.exec(
          `INSERT INTO orchestration_v2_projection_provider_threads SELECT 'other',thread_id,owner_node_id,provider,provider_session_id,status,first_run_ordinal,last_run_ordinal,updated_at,json_set(payload_json,'$.id','other'),driver,provider_instance_id FROM orchestration_v2_projection_provider_threads WHERE thread_id='thread-completed'`,
        );
      if (scenario === "tools") {
        for (const [index, toolName, ext] of [
          [1, "html_render", "html"],
          [2, "weather.get_weather", "html"],
          [3, "preview_recording_stop", "mp4"],
        ] as const) {
          const attachmentId = `thread-completed-00000000-0000-4000-a000-00000000000${index}-${ext}`;
          const output =
            index === 1
              ? { htmlRender: { attachmentId, title: "Chart", height: 420 } }
              : index === 2
                ? {
                    t3McpApp: {
                      attachmentId,
                      server: "weather",
                      tool: "get_weather",
                      resourceUri: "ui://weather/dashboard",
                    },
                    result: { content: [] },
                  }
                : { id: attachmentId };
          db.prepare(
            `UPDATE orchestration_v2_projection_turn_items SET type='dynamic_tool',payload_json=json_set(json_remove(payload_json,'$.messageId','$.text','$.attachments','$.inputIntent','$.createdBy','$.creationSource','$.streaming','$.exitCode','$.outputIndicatesFailure'),'$.type','dynamic_tool','$.input',json('{}'),'$.toolName',?,'$.output',json(?)) WHERE thread_id='thread-completed' AND ordinal=?`,
          ).run(toolName, JSON.stringify(output), 1000000 + index);
          NodeFS.writeFileSync(
            NodePath.join(dir, "attachments", attachmentId + "." + ext),
            toolName,
          );
        }
      }
      if (scenario === "nested") {
        db.exec(
          `UPDATE orchestration_v2_projection_turn_items SET type='user_input_request',payload_json=json_set(json_remove(payload_json,'$.messageId','$.text','$.attachments','$.inputIntent','$.createdBy','$.creationSource'),'$.type','user_input_request','$.questions',json('[]'),'$.requestId','q','$.questionAnswer',json_object('requestId','q','answers',json('{}'),'attachmentsByQuestionId',json_object('q',json_set((SELECT json_extract(payload_json,'$.attachments') FROM orchestration_v2_projection_messages WHERE json_array_length(payload_json,'$.attachments')>0 LIMIT 1),'$[0].id','nested')))) WHERE turn_item_id='turn-item:message:fixture-message-4'`,
        );
        const folder = NodePath.join(dir, "attachments");
        NodeFS.copyFileSync(
          NodePath.join(folder, NodeFS.readdirSync(folder)[0]!),
          NodePath.join(folder, "nested.png"),
        );
      }
      const media = NodePath.join(dir, "attachments");
      const jpeg = scenario === "legacy JPEG";
      if (jpeg) {
        db.exec(`UPDATE projection_thread_messages SET attachments_json=replace(replace(attachments_json,'pixel.png','photo.jpeg'),'image/png','image/jpeg') WHERE message_id='fixture-message-9';
        UPDATE orchestration_events SET payload_json=replace(replace(payload_json,'pixel.png','photo.jpeg'),'image/png','image/jpeg') WHERE event_type='thread.message-sent' AND json_extract(payload_json,'$.messageId')='fixture-message-9'`);
        const image = NodePath.join(media, NodeFS.readdirSync(media)[0]!);
        NodeFS.renameSync(image, image.replace(/\.png$/, ".jpg"));
      }
      db.close();
      if (fixture === "state-v2.sqlite")
        killedWriter(
          NodePath.join(dir, fixture),
          "UPDATE orchestration_v2_projection_threads SET deleted_at=NULL WHERE thread_id='thread-archived'",
        );
      const expectedMedia = treeDigest(media);
      if (scenario === "t3-code-v1" || scenario === "tools" || jpeg) {
        const tool = scenario === "tools";
        const flat = NodeFS.readdirSync(media).find((n) =>
          n.endsWith(tool ? ".mp4" : jpeg ? ".jpg" : ".png"),
        )!;
        const folder = NodePath.join(media, NodePath.parse(flat).name);
        NodeFS.mkdirSync(folder);
        NodeFS.renameSync(
          NodePath.join(media, flat),
          NodePath.join(folder, tool ? "clip.mp4" : jpeg ? "photo.jpg" : "pixel.png"),
        );
      }
      const profile = NodePath.join("providers", "antigravity", "example", "config");
      const shared = NodePath.join(NodePath.dirname(home.styalHome), "shared");
      if (scenario === "linked provider skills") {
        const config = NodePath.join(home.userdata, profile);
        NodeFS.mkdirSync(config, { recursive: true });
        NodeFS.mkdirSync(shared);
        NodeFS.writeFileSync(NodePath.join(shared, "instructions.md"), "shared");
        NodeFS.symlinkSync(shared, NodePath.join(config, "skills"), "junction");
        NodeFS.symlinkSync(
          NodePath.join(shared, "instructions.md"),
          NodePath.join(config, "instructions.md"),
          "file",
        );
      }
      const before = treeDigest(dir);
      if (fixture === "state-v2.sqlite") {
        const original = NodeFS.statfsSync;
        using _space = vi.spyOn(NodeFS, "statfsSync").mockImplementation((file) => {
          const info = original(file, { bigint: true });
          return NodePath.basename(String(file)).startsWith("move-history-")
            ? { ...info, bavail: 0n }
            : info;
        });
        expect(() => previewHistory(home.userdata, home.t3Home)).toThrow("free space");
        expect(treeDigest(dir)).toEqual(before);
      }
      const scan = previewHistory(home.userdata, home.t3Home);
      expect(scan).toMatchObject({
        threads: scenario === "matched streaming" ? 7 : 8,
        projects: 2,
      });
      const staged = yield* stage(home, { historyToken: scan.token });
      if (scenario === "linked provider skills") {
        for (const name of ["skills", "instructions.md"]) {
          const link = NodePath.join(staged.userdataDir, profile, name);
          expect(NodeFS.readlinkSync(link)).toBe(
            NodeFS.readlinkSync(NodePath.join(home.userdata, profile, name)),
          );
        }
        expect(NodeFS.readFileSync(NodePath.join(shared, "instructions.md"), "utf8")).toBe(
          "shared",
        );
      }
      if (scenario === "runless") {
        const next = yield* Effect.gen(function* () {
          const positions = yield* Positions.TurnItemPositionStoreV2;
          return yield* positions.allocate({
            threadId: ThreadId.make("thread-completed"),
            turnItemId: TurnItemId.make("later"),
            runId: null,
          });
        }).pipe(
          Effect.provide(
            Positions.layer.pipe(
              Layer.provide(
                NodeSqliteClient.layer({
                  filename: NodePath.join(staged.userdataDir, "statev2.sqlite"),
                }),
              ),
            ),
          ),
        );
        expect(next).toBe(3);
      }
      expect(treeDigest(dir)).toEqual(before);
      using copy = new NodeSqlite.DatabaseSync(NodePath.join(staged.userdataDir, "statev2.sqlite"));
      expect(
        copy
          .prepare("SELECT thread_id FROM orchestration_v2_projection_threads ORDER BY thread_id")
          .all()
          .map((row) => row.thread_id),
      ).toEqual([
        "thread-archived",
        "thread-beta",
        "thread-completed",
        "thread-empty",
        "thread-failed",
        "thread-settled",
        "thread-unsettled",
        "thread-worktree",
      ]);
      expect(
        copy
          .prepare(
            "SELECT thread_id FROM orchestration_v2_projection_threads WHERE archived_at IS NOT NULL",
          )
          .get()?.thread_id,
      ).toBe("thread-archived");
      if (scenario === "t3-code-v1")
        expect(
          copy
            .prepare(
              "SELECT title,json_extract(payload_json,'$.title') AS payload FROM orchestration_v2_projection_threads WHERE thread_id IN ('thread-archived','thread-empty') ORDER BY thread_id",
            )
            .all(),
        ).toEqual([
          { title: "Renamed work", payload: "Renamed work" },
          { title: "Untitled thread", payload: "Untitled thread" },
        ]);
      if (fixture === "t3-code-v1")
        expect(
          copy
            .prepare(
              "SELECT count(*) n FROM orchestration_v2_projection_threads t JOIN orchestration_v2_projection_provider_threads p ON p.provider_thread_id=t.active_provider_thread_id AND p.thread_id=t.thread_id WHERE json_extract(p.payload_json,'$.nativeThreadRef.nativeId') IS NOT NULL",
            )
            .get()?.n,
        ).toBe(7);
      if (scenario === "system")
        expect(
          copy
            .prepare(
              "SELECT type FROM orchestration_v2_projection_turn_items WHERE thread_id='thread-settled' AND type IN ('assistant_message','system_notice','reasoning') ORDER BY ordinal",
            )
            .all()
            .map((r) => r.type),
        ).toEqual(["assistant_message", "system_notice", "reasoning"]);
      if (scenario === "provider")
        expect(
          copy
            .prepare(
              "SELECT active_provider_thread_id AS id FROM orchestration_v2_projection_threads WHERE thread_id='thread-completed'",
            )
            .get()?.id,
        ).toContain("thread-completed");
      if (scenario === "order")
        expect(
          copy
            .prepare(
              "SELECT type FROM orchestration_v2_projection_turn_items WHERE thread_id='thread-completed' ORDER BY ordinal LIMIT 1",
            )
            .get()?.type,
        ).toBe("reasoning");
      if (scenario === "revert" || scenario === "matched streaming") {
        expect(
          copy
            .prepare(
              "SELECT * FROM orchestration_v2_projection_messages WHERE thread_id='thread-completed'",
            )
            .get(),
        ).toBeUndefined();
        return;
      }
      expect(treeDigest(NodePath.join(staged.userdataDir, "attachments"))).toEqual(expectedMedia);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
  it.effect.each([
    "unfinished",
    "unfinished message column",
    "unfinished message payload",
    "unfinished assistant streaming",
    "unfinished assistant status",
    "unfinished assistant column",
    "orphan run",
    "orphan run column",
    "orphan run payload",
    "bad cursor",
    "legacy transfer",
    "message collision",
    "stale provider",
    "unknown item",
    "unknown field",
    "owner",
    "wal",
    "attachment",
    "collision",
    "fork",
    "missing message",
    "text",
    "reasoning",
    "refs",
    "archive",
    "same size",
    "named change",
    "named sibling",
    "named link",
    "named mismatch",
    "named extension",
    "named size",
    "named directory link",
    "named hardlink",
    "named duplicate",
    "ambiguous source",
    "shadowed destination",
    "linked input",
    "attachment link",
    "fork membership",
    "provenance",
  ])("refuses a %s problem without changing either history", (problem) =>
    Effect.gen(function* () {
      const home = yield* makeHome((yield* tempRoot).path);
      const dir = NodePath.join(home.t3Home, "userdata");
      const fixture =
        [
          "unfinished",
          "bad cursor",
          "legacy transfer",
          "missing message",
          "text",
          "reasoning",
          "refs",
          "archive",
          "provenance",
          "ambiguous source",
          "shadowed destination",
        ].includes(problem) || problem.startsWith("named ")
          ? "t3-code-v1"
          : "t3-code";
      NodeFS.cpSync(
        NodePath.join(import.meta.dirname, "../dataImport/testFixtures", fixture),
        dir,
        { recursive: true },
      );
      const file = NodePath.join(dir, fixture === "t3-code" ? "statev2.sqlite" : "state.sqlite");
      using db = new NodeSqlite.DatabaseSync(file);
      db.exec(NodeFS.readFileSync(NodePath.join(dir, "state.sql"), "utf8"));
      db.exec("PRAGMA journal_mode=WAL;UPDATE projection_projects SET title='Sample'");
      if (problem === "orphan run" || problem === "orphan run column")
        db.exec(
          "UPDATE orchestration_v2_projection_turn_items SET run_id='missing' WHERE thread_id='thread-completed' AND ordinal=1000001",
        );
      if (problem === "orphan run" || problem === "orphan run payload")
        db.exec(
          "UPDATE orchestration_v2_projection_turn_items SET payload_json=json_set(payload_json,'$.runId','missing') WHERE thread_id='thread-completed' AND ordinal=1000001",
        );
      if (problem === "unfinished assistant column")
        db.exec(
          "UPDATE orchestration_v2_projection_turn_items SET status='waiting' WHERE thread_id='thread-completed' AND type='assistant_message'",
        );
      if (problem === "unfinished assistant status")
        db.exec(
          "UPDATE orchestration_v2_projection_turn_items SET payload_json=json_set(payload_json,'$.status','running') WHERE thread_id='thread-completed' AND type='assistant_message'",
        );
      if (problem === "unfinished assistant streaming")
        db.exec(
          "UPDATE orchestration_v2_projection_turn_items SET payload_json=json_set(payload_json,'$.streaming',json('true')) WHERE thread_id='thread-completed' AND type='assistant_message'",
        );
      if (problem === "unfinished message payload")
        db.exec(
          "UPDATE orchestration_v2_projection_messages SET payload_json=json_set(payload_json,'$.streaming',json('true')) WHERE thread_id='thread-completed' AND role='assistant'",
        );
      if (problem === "unfinished message column")
        db.exec(
          "UPDATE orchestration_v2_projection_messages SET streaming=1 WHERE thread_id='thread-completed' AND role='assistant'",
        );
      if (problem === "unfinished")
        db.exec(
          "UPDATE projection_thread_messages SET is_streaming=1 WHERE thread_id='thread-settled' AND role='assistant';DELETE FROM orchestration_events WHERE sequence=62",
        );
      if (problem === "bad cursor")
        db.exec("UPDATE provider_session_runtime SET resume_cursor_json='{}'");
      if (problem === "legacy transfer")
        db.exec(
          "ALTER TABLE projection_threads ADD COLUMN source_thread_id TEXT; UPDATE projection_threads SET source_thread_id='original'",
        );
      if (problem === "stale provider")
        db.exec(
          "UPDATE orchestration_v2_projection_threads SET active_provider_thread_id=NULL WHERE thread_id='thread-completed'",
        );
      if (problem === "message collision")
        home.seed(
          project("p1", "Original") +
            thread("original", "Original") +
            `INSERT INTO orchestration_v2_projection_messages(message_id,thread_id,role,streaming,created_at,updated_at,payload_json) VALUES ('fixture-message-4','original','user',0,'${at}','${at}','{}')`,
        );
      if (problem === "unknown item")
        db.exec(
          "UPDATE orchestration_v2_projection_turn_items SET type='future',payload_json=json_set(payload_json,'$.type','future')",
        );
      if (problem === "unknown field")
        db.exec(
          "UPDATE orchestration_v2_projection_turn_items SET payload_json=json_set(payload_json,'$.future',42)",
        );
      if (problem === "owner")
        db.exec(
          "UPDATE orchestration_v2_projection_provider_threads SET payload_json=json_set(payload_json,'$.appThreadId','another')",
        );
      if (problem === "missing message")
        db.exec("DELETE FROM orchestration_events WHERE event_type='thread.message-sent'");
      if (problem === "text" || problem === "reasoning")
        db.prepare("UPDATE projection_thread_messages SET text='different' WHERE role=?").run(
          problem === "text" ? "user" : "reasoning",
        );
      if (problem === "archive") db.exec("UPDATE projection_threads SET archived_at=NULL");
      if (problem === "refs")
        db.exec("UPDATE projection_thread_messages SET attachments_json='[]'");
      if (problem === "provenance")
        db.exec(
          "UPDATE orchestration_events SET payload_json=json_set(payload_json,'$.forkedFrom.threadId','other') WHERE event_type='thread.created'",
        );
      if (problem === "fork membership")
        db.exec(
          "ALTER TABLE orchestration_v2_projection_threads ADD COLUMN fork_run_ids_json TEXT;UPDATE orchestration_v2_projection_threads SET fork_run_ids_json='[]' WHERE thread_id='thread-completed'",
        );
      if (problem === "attachment link") {
        const folder = NodePath.join(home.userdata, "attachments", "example");
        NodeFS.mkdirSync(folder, { recursive: true });
        NodeFS.symlinkSync(
          NodePath.join(dir, "attachments"),
          NodePath.join(folder, "linked"),
          "junction",
        );
      }
      if (problem === "linked input")
        NodeFS.symlinkSync(
          NodePath.join(dir, "attachments"),
          NodePath.join(home.userdata, "attachments"),
          "junction",
        );
      if (problem === "fork")
        db.exec(
          "UPDATE orchestration_v2_projection_threads SET payload_json=json_set(payload_json,'$.forkHistoryMaterialized',json('true'))",
        );
      const attachments = NodePath.join(dir, "attachments");

      if (problem.startsWith("named ")) {
        const flat = NodePath.join(attachments, NodeFS.readdirSync(attachments)[0]!);
        const folder = flat.slice(0, -4);
        const nested = NodePath.join(folder, "pixel.png");
        const outside = NodePath.join(dir, "outside");
        NodeFS.mkdirSync(folder);
        NodeFS.renameSync(flat, nested);
        if (problem === "named sibling")
          NodeFS.writeFileSync(NodePath.join(folder, "other.png"), "other");
        if (problem === "named duplicate") NodeFS.copyFileSync(nested, flat);
        if (problem === "named mismatch")
          NodeFS.renameSync(nested, NodePath.join(folder, "other.png"));
        if (problem === "named extension") {
          const name = "pixel.jpg";
          db.prepare(
            "UPDATE projection_thread_messages SET attachments_json=json_set(attachments_json,'$[0].name',?) WHERE message_id='fixture-message-9'",
          ).run(name);
          NodeFS.renameSync(nested, NodePath.join(folder, name));
        }
        if (problem === "named size") NodeFS.appendFileSync(nested, "!");
        if (problem === "named hardlink") NodeFS.linkSync(nested, outside);
        if (problem === "named link" || problem === "named directory link") {
          const path = problem === "named link" ? nested : folder;
          NodeFS.renameSync(path, outside);
          NodeFS.symlinkSync(outside, path, problem === "named link" ? "file" : "junction");
        }
        if (problem !== "named change") {
          expect(() => previewHistory(home.userdata, home.t3Home)).toThrow(/attachment/);
          return;
        }
        const token = previewHistory(home.userdata, home.t3Home).token;
        NodeFS.writeFileSync(nested, Buffer.alloc(NodeFS.statSync(nested).size));
        expect((yield* Effect.flip(stage(home, { historyToken: token }))).message).toContain(
          "attachments changed",
        );
        return;
      }
      if (problem === "ambiguous source" || problem === "shadowed destination") {
        const folder =
          problem === "ambiguous source"
            ? attachments
            : NodePath.join(home.userdata, "attachments");
        NodeFS.mkdirSync(folder, { recursive: true });
        const name = NodeFS.readdirSync(attachments)[0]!;
        NodeFS.writeFileSync(
          NodePath.join(folder, name.replace(/\.png$/, ".jpg")),
          Buffer.alloc(NodeFS.statSync(NodePath.join(attachments, name)).size, 1),
        );
        if (problem === "ambiguous source") {
          const originals = [treeDigest(home.userdata), treeDigest(dir)];
          expect(() => previewHistory(home.userdata, home.t3Home)).toThrow(/ambiguous attachment/);
          expect([treeDigest(home.userdata), treeDigest(dir)]).toEqual(originals);
          return;
        }
      }
      if (problem === "collision")
        NodeFS.cpSync(attachments, NodePath.join(home.userdata, "attachments"), {
          recursive: true,
        });
      const scan = previewHistory(home.userdata, home.t3Home);
      expect(scan.threads).toBe(8);
      if (problem === "collision")
        NodeFS.writeFileSync(
          NodePath.join(home.userdata, "attachments", NodeFS.readdirSync(attachments)[0]!),
          "other",
        );
      if (problem === "attachment") NodeFS.renameSync(attachments, attachments + "-missing");
      if (problem === "same size") {
        const image = NodePath.join(attachments, NodeFS.readdirSync(attachments)[0]!);
        NodeFS.writeFileSync(image, Buffer.alloc(NodeFS.statSync(image).size));
      }
      if (problem === "wal") db.exec("UPDATE projection_projects SET title='Changed'");
      const originals = [treeDigest(home.userdata), treeDigest(dir)];
      const failure = yield* Effect.flip(stage(home, { historyToken: scan.token }));
      expect(failure.message).toContain("Couldn’t safely include");
      if (problem === "attachment link") {
        expect(failure.message).toContain(
          NodePath.join(home.userdata, "attachments", "example", "linked"),
        );
        const report = NodeFS.readFileSync(
          NodePath.join(stageDir(home), "move-report.txt"),
          "utf8",
        );
        expect(report).not.toContain("example");
      }
      if (problem === "fork membership") expect(failure.message).toContain("fork");
      if (problem.startsWith("orphan run")) expect(failure.message).toContain("run ownership");
      if (problem.startsWith("unfinished")) expect(failure.message).toContain("unfinished");
      if (problem === "provenance") expect(failure.message).toContain("legacy fork");
      if (problem === "unknown item") expect(failure.message).toContain("V2");
      if (problem === "bad cursor") expect(failure.message).toContain("continuation");
      expect([treeDigest(home.userdata), treeDigest(dir)]).toEqual(originals);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
  it.effect(
    "counts neither matching IDs nor deleted destination IDs and keeps inclusion off by default",
    () =>
      Effect.gen(function* () {
        const home = yield* makeHome((yield* tempRoot).path);
        const dir = NodePath.join(home.t3Home, "userdata");
        NodeFS.mkdirSync(dir, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(dir, "settings.json"), "{}");
        expect(previewHistory(home.userdata, home.t3Home).threads).toBe(0);
        const file = NodePath.join(dir, "state.sqlite");
        using db = new NodeSqlite.DatabaseSync(file);
        db.exec(
          NodeFS.readFileSync(
            NodePath.join(import.meta.dirname, "../dataImport/testFixtures/t3-code-v1/state.sql"),
            "utf8",
          ),
        );
        home.seed(
          project("p1", "Existing") +
            thread("thread-completed", "Existing") +
            thread("thread-beta", "Deleted") +
            "UPDATE orchestration_v2_projection_threads SET deleted_at='gone' WHERE thread_id='thread-beta'",
        );
        const prepare = NodeSqlite.DatabaseSync.prototype.prepare;
        {
          using _change = vi
            .spyOn(NodeSqlite.DatabaseSync.prototype, "prepare")
            .mockImplementation(function (this: NodeSqlite.DatabaseSync, query: string) {
              if (query.startsWith("SELECT project_id,workspace_root,deleted_at"))
                killedWriter(home.dbPath, project("late", "Late"));
              return prepare.call(this, query);
            });
          expect(() => previewHistory(home.userdata, home.t3Home)).toThrow(
            "Couldn’t safely include",
          );
        }
        expect(previewHistory(home.userdata, home.t3Home)).toMatchObject({
          threads: 6,
          projects: 1,
        });
        home.seed("DELETE FROM orchestration_v2_projection_threads");
        const staged = yield* stage(home);
        using copy = new NodeSqlite.DatabaseSync(
          NodePath.join(staged.userdataDir, "statev2.sqlite"),
        );
        expect(
          copy.prepare("SELECT count(*) AS n FROM orchestration_v2_projection_threads").get()?.n,
        ).toBe(0);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
  it.effect("counts archived conversations and only user-initiated runs in retained projects", () =>
    Effect.gen(function* () {
      const home = yield* makeHome((yield* tempRoot).path);
      expect(desktopHistory(home.userdata)).toBeUndefined();
      home.seed(
        project("p1", "Sample") +
          thread("t1", "Archive") +
          thread("t2", "Fork", { lineage: { relationshipToParent: "fork" }, delegatedFrom: null }) +
          thread("side", "Side", { lineage: { sideChat: true } }) +
          thread("sub", "Subagent", { lineage: { relationshipToParent: "subagent" } }) +
          thread("task", "Task", {
            delegatedFrom: { environmentId: "other", threadId: "parent", title: "Task" },
          }) +
          run("r1", "t1", "completed") +
          `
        UPDATE orchestration_v2_projection_threads SET archived_at='${at}';
        INSERT INTO orchestration_v2_projection_messages(message_id,thread_id,run_id,role,streaming,created_at,updated_at,payload_json)
        VALUES ('m1','t1','r1','user',0,'${at}','${at}','{"createdBy":"user","creationSource":"mobile"}');`,
      );
      const totals = { projects: 1, threads: 2, turns: 1, first: at, legacy: 0 };
      expect(desktopHistory(home.userdata)).toEqual(totals);
      home.seed(
        "UPDATE orchestration_v2_projection_threads SET deleted_at='gone' WHERE thread_id='t2'",
      );
      expect(desktopHistory(home.userdata)).toEqual({ ...totals, threads: 1 });
      for (const patch of [
        { scheduledTaskId: "s" },
        { createdBy: "agent" },
        { creationSource: "server" },
        { idleCompaction: {} },
      ]) {
        home.seed(
          `UPDATE orchestration_v2_projection_messages SET payload_json='${json({ createdBy: "user", creationSource: "web", ...patch })}'`,
        );
        expect(desktopHistory(home.userdata)).toBeUndefined();
      }
      home.seed(`UPDATE orchestration_v2_projection_messages SET payload_json='{"createdBy":"user","creationSource":"web"}';
        UPDATE projection_projects SET deleted_at='gone';`);
      expect(desktopHistory(home.userdata)).toBeUndefined();
      home.seed("DROP TABLE orchestration_v2_projection_messages");
      expect(desktopHistory(home.userdata)).toBeUndefined();
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("excludes guest posts and cancelled queue entries while retaining started turns", () =>
    Effect.gen(function* () {
      const home = yield* makeHome((yield* tempRoot).path);
      home.seed(
        project("p1", "Sample") +
          thread("t1", "Sample") +
          run("r1", "t1", "cancelled") +
          `
        INSERT INTO orchestration_v2_projection_messages(message_id,thread_id,run_id,role,streaming,created_at,updated_at,payload_json)
        VALUES ('m1','t1','r1','user',0,'${at}','${at}','{"createdBy":"user","creationSource":"web"}');`,
      );
      expect(desktopHistory(home.userdata)).toBeUndefined();
      home.seed(
        `UPDATE orchestration_v2_projection_runs SET payload_json=json_set(payload_json,'$.startedAt','${at}')`,
      );
      expect(desktopHistory(home.userdata)).toMatchObject({ turns: 1 });
      home.seed(
        `UPDATE orchestration_v2_projection_messages SET payload_json=json_set(payload_json,'$.context.guest.guestMessageId','guest')`,
      );
      expect(desktopHistory(home.userdata)).toBeUndefined();
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    { origin: { historyOrigin: "v1_import" }, source: "server" },
    {
      origin: { forkHistoryMaterialized: true, lineage: { relationshipToParent: "fork" } },
      source: "web",
    },
  ])("keeps imported $source history out of personal totals", ({ origin, source }) =>
    Effect.gen(function* () {
      const home = yield* makeHome((yield* tempRoot).path);
      home.seed(
        project("p1", "Sample") +
          thread("t1", "Imported", origin) +
          `
        INSERT INTO orchestration_v2_projection_messages(message_id,thread_id,run_id,role,streaming,created_at,updated_at,payload_json)
        VALUES ('old','t1',NULL,'user',0,'2024-01-01','2024-01-01','{"createdBy":"user","creationSource":"${source}","legacyTurnId":"old"}');`,
      );
      expect(desktopHistory(home.userdata)).toEqual({
        projects: 1,
        threads: 1,
        turns: 0,
        first: null,
        legacy: 1,
      });
      home.seed(
        run("r1", "t1", "completed") +
          `
        INSERT INTO orchestration_v2_projection_messages(message_id,thread_id,run_id,role,streaming,created_at,updated_at,payload_json)
        VALUES ('m1','t1','r1','user',0,'${at}','${at}','{"createdBy":"user","creationSource":"web"}');`,
      );
      expect(desktopHistory(home.userdata)).toEqual({
        projects: 1,
        threads: 1,
        turns: 1,
        first: null,
        legacy: 1,
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("counts the human follow-up in a delegated thread, not the agent’s opening run", () =>
    Effect.gen(function* () {
      const home = yield* makeHome((yield* tempRoot).path);
      home.seed(
        project("p1", "Sample") +
          thread("parent", "Parent") +
          thread("t1", "Delegate", {
            lineage: {
              parentThreadId: "parent",
              relationshipToParent: "subagent",
              rootThreadId: "parent",
            },
          }) +
          run("r1", "t1", "completed") +
          `
        UPDATE orchestration_v2_projection_runs SET payload_json=json_set(payload_json,'$.delegatedTaskId','task1');
        INSERT INTO orchestration_v2_projection_runs(run_id,thread_id,ordinal,provider,status,requested_at,payload_json)
        VALUES ('r2','t1',2,'codex','completed','${at}','{"delegatedTaskId":"task2","userMessageId":"m2"}');
        INSERT INTO orchestration_v2_projection_messages(message_id,thread_id,run_id,role,streaming,created_at,updated_at,payload_json)
        VALUES ('m1','t1','r1','user',0,'${at}','${at}','{"createdBy":"agent","creationSource":"mcp"}'),
               ('m2','t1','r2','user',0,'${at}','${at}','{"createdBy":"user","creationSource":"mobile"}');`,
      );
      expect(desktopHistory(home.userdata)).toEqual({
        projects: 1,
        threads: 1,
        turns: 1,
        first: at,
        legacy: 0,
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("requires a saved project before offering a preview move", () =>
    Effect.gen(function* () {
      const root = yield* tempRoot;
      const home = yield* makeHome(root.path);
      home.writeSettings({});
      expect(desktopMoveReadiness(home.userdata)).toBe("empty");
      home.seed(project("p1", "Sample"));
      expect(desktopMoveReadiness(home.userdata)).toBe("ready");
      yield* stage(home);
      home.seed("UPDATE projection_projects SET deleted_at = '2026-01-01'");
      expect(desktopMoveReadiness(home.userdata)).toBe("empty");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "stages a converted home with settings, secrets and files, leaving styal untouched",
    () =>
      Effect.gen(function* () {
        const root = yield* tempRoot;
        const home = yield* makeHome(root.path);
        const watch = {
          startedAt: at,
          headSha: null,
          failedChecks: [],
          passed: false,
          remarksThrough: at,
          remarkIds: [],
          conflicting: false,
          wakes: 0,
        };
        const link = {
          host: "example.test",
          repository: "fixture/demo",
          number: 1,
          url: "https://example.test/fixture/demo/pull/1",
          source: "manual",
          linkedAt: at,
          snapshot: null,
          stack: null,
        };
        const requestPayload = {
          id: "rr1",
          nodeId: "n1",
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "permission",
          status: "resolved",
          createdAt: at,
          resolvedAt: at,
          responseCapability: { type: "server" },
        };
        const providerThread = {
          id: "pt1",
          driver: "codex",
          providerInstanceId: "codex",
          providerSessionId: null,
          appThreadId: "t1",
          ownerNodeId: null,
          nativeThreadRef: null,
          nativeConversationHeadRef: null,
          status: "active",
          firstRunOrdinal: null,
          lastRunOrdinal: null,
          handoffIds: [],
          forkedFrom: null,
          createdAt: at,
          updatedAt: at,
        };
        home.seed(
          project("p1", "Fixture project", [
            {
              id: "a",
              name: "Deploy",
              command: "true",
              runOnWorktreeCreate: false,
              icon: "deploy",
            },
            { id: "b", name: "Lint", command: "true", runOnWorktreeCreate: false, icon: "lint" },
          ]) +
            event(1, "project", "p1", "project.created", {
              projectId: "p1",
              workspaceRoot: "/work/p1",
              defaultModelSelection: null,
              createdAt: at,
              updatedAt: at,
              title: "Fixture project",
              scripts: [
                {
                  id: "a",
                  name: "Deploy",
                  command: "true",
                  runOnWorktreeCreate: false,
                  icon: "database",
                },
              ],
            }) +
            thread("t1", "Fixture thread", {
              id: "t1",
              projectId: "p1",
              title: "Fixture thread",
              createdBy: "user",
              creationSource: "web",
              providerInstanceId: "codex",
              modelSelection: { instanceId: "codex", model: "sample" },
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              activeProviderThreadId: null,
              lineage: { rootThreadId: "t1", parentThreadId: null, relationshipToParent: null },
              forkedFrom: null,
              createdAt: at,
              updatedAt: at,
              archivedAt: null,
              deletedAt: null,
              pullRequests: [{ ...link, watch }],
              limitRecovery: { runId: "r1", resetAt: at, autoResume: true },
            }) +
            run("r1", "t1", "completed") +
            runtimeRequest("resolved", requestPayload) +
            event(2, "thread", "t1", "runtime-request.updated", requestPayload) +
            event(3, "thread", "t1", "provider-thread.updated", {
              ...providerThread,
              pendingBackgroundTasks: [
                { kind: "command", taskId: "one", command: { input: "npm run dev", owner: "x" } },
                { kind: "command", taskId: "two", command: { owner: "y" } },
                { kind: "command", taskId: "three", command: "plain" },
              ],
            }) +
            `INSERT INTO orchestration_v2_projection_provider_threads(provider_thread_id,thread_id,provider,status,updated_at,payload_json)
             VALUES ('pt1','t1','codex','active','${at}','${json({ ...providerThread, pendingBackgroundTasks: [{ kind: "command", taskId: "one" }] })}');` +
            schedule("Nightly fixture", "succeeded") +
            `INSERT INTO auth_sessions(session_id,subject,scopes,method,issued_at,expires_at)
             VALUES ('s1','owner','[]','pairing','${at}','${at}');` +
            // Present only for a while after a re-derive pass changed items.
            "CREATE TABLE styal_legacy_v1_rederived_items (turn_item_id TEXT PRIMARY KEY);",
        );
        const env = { name: "OPENAI_API_KEY", value: "", sensitive: true, valueRedacted: true };
        const reference = { provider: "vault", reference: "op://fixture/item/field" };
        const secretProviders = {
          vault: { kind: "one_password", label: "Fixture", config: { account: "fixture-account" } },
          other: { kind: "fixture", label: "Unknown kind" },
        };
        home.writeSettings({
          providerInstances: {
            "codex-work": {
              driver: "codex",
              // The same protected variable twice, as styal's settings code tolerates.
              environment: [
                env,
                env,
                { name: "PLAIN", value: "1" },
                { name: "FROM_VAULT", value: "", sensitive: true, secret: reference },
              ],
            },
            gravity: { driver: "antigravity", config: { apiKey: SECRET_REDACTED } },
          },
          secretProviders,
          defaultRuntimeMode: "approval-required",
          defaultThreadEnvMode: "worktree",
          enableAgentBrowserAccess: false,
          linkedEnvironmentsEnabled: true,
          incomingMachineAccess: "view-only",
          defaultProjectScripts: [
            { id: "s", name: "Setup", command: "true", runOnWorktreeCreate: false, icon: "deploy" },
          ],
          projectSettingsFolded: true,
          projectSettingsOverrides: {
            p1: {
              defaultThreadEnvMode: "worktree",
              defaultRuntimeMode: "approval-required",
              enableAgentBrowserAccess: false,
              providerInstances: { "codex-work": { enabled: false } },
              defaultAutoPull: true,
              worktreeCleanup: { onMerge: true },
            },
          },
          projectCoordinatorsEnabled: true,
        });
        const secrets = NodePath.join(home.userdata, "secrets");
        NodeFS.mkdirSync(secrets);
        const envSlot = slot("env", "codex-work", "OPENAI_API_KEY");
        const configSlot = slot("config", "gravity", "antigravity", "apiKey");
        NodeFS.writeFileSync(NodePath.join(secrets, envSlot), "synthetic-env");
        NodeFS.writeFileSync(NodePath.join(secrets, configSlot), "synthetic-config");
        NodeFS.writeFileSync(NodePath.join(secrets, "unrelated.bin"), "not carried");
        // Attachments relocated to another folder through a link at the tree's root.
        const attachments = NodePath.join(root.path, "attachments-elsewhere");
        NodeFS.mkdirSync(NodePath.join(attachments, "t1"), { recursive: true });
        const image = NodePath.join(attachments, "t1", "image.png");
        NodeFS.writeFileSync(image, "png");
        NodeFS.utimesSync(image, 1767225600, 1767225600); // `at`, in seconds
        NodeFS.symlinkSync(attachments, NodePath.join(home.userdata, "attachments"), "junction");
        const codex = NodePath.join(home.userdata, "providers", "codex");
        const shadow = NodePath.join(codex, "work", "shadow");
        NodeFS.mkdirSync(shadow, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(shadow, "auth.json"), "{}");
        const shared = NodePath.join(root.path, "shared-codex");
        NodeFS.mkdirSync(shared);
        NodeFS.symlinkSync(shared, NodePath.join(shadow, "skills"), "junction");
        NodeFS.symlinkSync("work", NodePath.join(codex, "current"), "dir");
        const before = treeDigest(home.styalHome);

        const copied: string[] = [];
        const { userdataDir, protectedValues } = yield* stage(home, {
          log: (line) => {
            if (line === "Converting projects and threads.")
              copied.push(...NodeFS.readdirSync(NodePath.join(stageDir(home), "userdata")));
          },
        });

        expect(copied.toSorted()).toEqual(["attachments", "providers"]);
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
          { kind: "command", taskId: "one", command: "npm run dev" },
          { kind: "command", taskId: "two" },
          { kind: "command", taskId: "three", command: "plain" },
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
          {
            status: "idle",
            payload_json: JSON.stringify({
              ...providerThread,
              status: "idle",
              pendingBackgroundTasks: [],
            }),
          },
        ]);
        const [threadPayload] = payloads(
          db,
          "SELECT payload_json FROM orchestration_v2_projection_threads",
        );
        expect(threadPayload.pullRequests).toEqual([{ ...link, endedWatch: watch }]);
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
            "SELECT name FROM sqlite_master WHERE name IN ('yngatech_sql_migrations','hardware_leases','styal_legacy_v1_rederived_items')",
          ),
        ).toEqual([]);

        const settingsPath = NodePath.join(userdataDir, "settings.json");
        const settings = JSON.parse(NodeFS.readFileSync(settingsPath, "utf8"));
        expect(settings).toMatchObject({
          projectSettingsFolded: true,
          defaultAutoPull: false,
          autoResumeLimitedThreads: false,
          enablePreviewTunnel: false,
          defaultRuntimeMode: "approval-required",
          defaultThreadEnvMode: "worktree",
          enableAgentBrowserAccess: false,
          linkedEnvironmentsEnabled: false,
          secretProviders,
        });
        expect(settings.providerInstances.gravity.config.apiKey).toBe(SECRET_REDACTED);
        expect(settings.providerInstances["codex-work"].environment[3].secret).toEqual(reference);
        expect(settings.defaultProjectScripts[0].icon).toBe("play");
        expect(settings.projectSettingsOverrides).toEqual({
          p1: {
            defaultThreadEnvMode: "worktree",
            defaultRuntimeMode: "approval-required",
            enableAgentBrowserAccess: false,
            providerInstances: { "codex-work": { enabled: false } },
          },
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
        const stagedImage = NodePath.join(userdataDir, "attachments", "t1", "image.png");
        expect(NodeFS.lstatSync(NodePath.join(userdataDir, "attachments")).isDirectory()).toBe(
          true,
        );
        expect(NodeFS.readFileSync(stagedImage, "utf8")).toBe("png");
        expect(NodeFS.statSync(stagedImage).mtime.toISOString()).toBe(at);
        const stagedCodex = NodePath.join(userdataDir, "providers", "codex");
        expect(
          NodeFS.readFileSync(NodePath.join(stagedCodex, "work", "shadow", "auth.json"), "utf8"),
        ).toBe("{}");
        expect(NodeFS.realpathSync(NodePath.join(stagedCodex, "work", "shadow", "skills"))).toBe(
          NodeFS.realpathSync(shared),
        );
        expect(NodeFS.readlinkSync(NodePath.join(stagedCodex, "current"))).toBe("work");
        expect(protectedValues).toBe(2);
        expect(NodeFS.existsSync(NodePath.join(stageDir(home), "move-report.txt"))).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("checks the SQLite streaming bit independently of the decoded message payload", () =>
    Effect.gen(function* () {
      const root = yield* tempRoot;
      const home = yield* makeHome(root.path);
      const payload = {
        id: "m1",
        threadId: "t1",
        runId: null,
        nodeId: null,
        createdBy: "user",
        creationSource: "web",
        role: "user",
        text: "Synthetic message",
        attachments: [],
        streaming: false,
        createdAt: at,
        updatedAt: at,
      };
      home.seed(`INSERT INTO orchestration_v2_projection_messages(message_id,thread_id,role,streaming,created_at,updated_at,payload_json)
        VALUES('m1','t1','user',0,'${at}','${at}','${json(payload)}')`);
      const { userdataDir } = yield* stage(home);
      const db = new NodeSqlite.DatabaseSync(NodePath.join(userdataDir, "statev2.sqlite"));
      try {
        db.exec("UPDATE orchestration_v2_projection_messages SET streaming=2");
      } finally {
        db.close();
      }
      expect(() => checkStockHome(userdataDir, () => {})).toThrow(
        "orchestration_v2_projection_messages $.streaming",
      );
      const recoveryDb = new NodeSqlite.DatabaseSync(NodePath.join(userdataDir, "statev2.sqlite"));
      try {
        recoveryDb.exec("UPDATE orchestration_v2_projection_messages SET streaming=1");
      } finally {
        recoveryDb.close();
      }
      expect(() => checkStockHome(userdataDir, () => {})).toThrow("stock recovery: streaming");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.each<{
    name: string;
    seed?: string;
    settings?: (home: Home) => unknown;
    step: string;
    label: string;
    notAdvised?: string;
    needsStartup?: boolean;
  }>([
    {
      name: "invalid default runtime mode",
      settings: () => ({ projectSettingsFolded: true, defaultRuntimeMode: "not-a-mode" }),
      step: "stock-shape",
      label: "settings.json $.defaultRuntimeMode",
    },
    {
      name: "malformed 1Password account",
      settings: () => ({
        projectSettingsFolded: true,
        secretProviders: {
          "private-canary": {
            kind: "one_password",
            label: "private-canary",
            config: { account: "private-canary invalid" },
          },
        },
      }),
      step: "stock-shape",
      label: "settings.json $.secretProviders one_password $.account",
    },
    ...Object.entries({
      codex: "binaryPath",
      claudeAgent: "homePath",
      antigravity: "authMethod",
      cursor: "binaryPath",
      fx: "binaryPath",
      opencode: "binaryPath",
      kiro: "binaryPath",
      pi: "binaryPath",
      muse: "binaryPath",
      acpRegistry: "commandPath",
    }).map(([driver, field]) => ({
      name: "malformed " + driver + " instance config",
      settings: () => ({
        projectSettingsFolded: true,
        providerInstances: { "private-canary": { driver, enabled: false, config: { [field]: 5 } } },
      }),
      step: "stock-shape",
      label: "settings.json $.providerInstances " + driver + " $." + field,
    })),
    {
      name: "missing prompt anchor",
      seed: event(1, "thread", "t1", "subagent.updated", {
        id: "n1",
        threadId: "t1",
        runId: null,
        parentNodeId: "parent",
        origin: "provider_native",
        createdBy: "agent",
        driver: "claudeAgent",
        providerInstanceId: "claudeAgent",
        providerThreadId: null,
        childThreadId: null,
        nativeTaskRef: null,
        prompt: "",
        promptSequence: 12345,
        progress: "",
        title: "Fixture",
        model: null,
        status: "running",
        result: null,
        startedAt: at,
        completedAt: null,
        updatedAt: at,
      }),
      step: "stock-shape",
      label: "orchestration_events subagent.updated $.event.payload.prompt",
    },
    {
      name: "malformed project deletion",
      seed: event(1, "project", "p1", "project.deleted", { projectId: "p1", deletedAt: null }),
      step: "stock-shape",
      label: "orchestration_events project.deleted $.payload.deletedAt",
    },
    {
      name: "malformed project script",
      seed: project("other", "private-canary", [{ id: "canary", command: "true", icon: "play" }]),
      step: "stock-shape",
      label: "projection_projects $.scripts",
    },
    {
      name: "malformed schedule",
      seed:
        schedule("private-canary", "succeeded") + "UPDATE scheduled_tasks SET schedule_json='null'",
      step: "stock-shape",
      label: "scheduled_tasks $.schedule",
    },
    {
      name: "malformed provider runtime",
      seed: `INSERT INTO provider_session_runtime(thread_id,provider_name,adapter_key,status,last_seen_at)
        VALUES('private-canary','codex','codex','private-canary','2026-01-01T00:00:00Z')`,
      step: "stock-shape",
      label: "provider_session_runtime $.status",
    },
    {
      name: "malformed project setting inside a user-named override",
      settings: () => ({
        projectSettingsFolded: true,
        projectSettingsOverrides: { "private-canary": { defaultRuntimeMode: "private-canary" } },
      }),
      step: "stock-shape",
      label: "settings.json $.projectSettingsOverrides",
    },
    {
      name: "running turn",
      seed: Array.from(
        { length: 12 },
        (_, i) => thread(`t${i}`, `Busy thread ${i}`) + run(`r${i}`, `t${i}`, "running"),
      ).join(""),
      step: "convert",
      label: "orchestration_v2_projection_runs: 12 threads",
    },
    {
      name: "unanswered approval",
      seed: thread("t1", "Busy thread") + runtimeRequest("pending"),
      step: "convert",
      label: "orchestration_v2_projection_runtime_requests: 1 threads",
    },
    {
      name: "queued message",
      seed: thread("t1", "Busy thread") + turnItem("q1", null, "user_message", "pending"),
      step: "convert",
      label: "orchestration_v2_projection_turn_items: 1 threads",
    },
    {
      name: "background command still running",
      seed:
        thread("t1", "Busy thread") +
        run("r1", "t1", "completed") +
        turnItem("c1", "r1", "command_execution", "running"),
      step: "convert",
      label: "Background command on a finished run: 1 threads",
    },
    {
      name: "running scheduled task",
      seed: schedule("Busy thread", "running"),
      step: "convert",
      label: "scheduled_tasks: 1 threads",
    },
    {
      name: "unfinished history import",
      needsStartup: true,
      seed: `INSERT INTO projection_threads(thread_id,project_id,title,created_at,updated_at)
        VALUES ('v1','p1','Busy thread','${at}','${at}');`,
      step: "convert",
      label: "Unimported V1 thread: 1 threads",
    },
    {
      // Caught only by stock's recovery checks, after the conversion's own changes.
      name: "queued run stock would resume",
      seed: thread("t1", "Busy thread") + run("r1", "t1", "queued"),
      step: "convert",
      label: "queued-runs: 1 threads",
    },
    {
      name: "migration ledger missing an id",
      needsStartup: true,
      seed: "DELETE FROM effect_sql_migrations WHERE migration_id=86;",
      step: "history",
      label: "Migration ledger effect_sql_migrations at ids 86",
    },
    {
      name: "migration ledger naming another migration",
      seed: "UPDATE effect_sql_migrations SET name='Other' WHERE migration_id=60;",
      step: "history",
      label: "Migration ledger names effect_sql_migrations at ids 60",
      // Updating cannot fix a ledger another build wrote.
      notAdvised: "Update styal",
    },
    {
      name: "later old-history pass not finished",
      needsStartup: true,
      seed: "DELETE FROM orchestration_v2_projection_metadata WHERE projection_name='legacy-tool-items-rederived';",
      step: "history",
      label: "Unfinished history pass: legacy-tool-items-rederived",
    },
    {
      name: "old-history fence still pending",
      needsStartup: true,
      seed: marker("legacy-plans-reasoning-fence-pending"),
      step: "history",
      label: "Unfinished history pass: legacy-plans-reasoning-fence-pending",
    },
    {
      name: "settings file not yet folded",
      seed: "UPDATE projection_projects SET auto_pull = 1;",
      needsStartup: true,
      settings: () => ({}),
      step: "settings",
      label: "styal has not yet moved project defaults into its settings",
    },
    {
      name: "settings file of another shape",
      settings: () => "[]",
      step: "settings",
      label: "does not have the shape styal writes",
    },
    {
      name: "provider path inside styal's data",
      settings: (home: Home) => ({
        projectSettingsFolded: true,
        providerInstances: {
          work: {
            driver: "codex",
            config: { homePath: NodePath.join(home.userdata, "providers", "codex", "work") },
          },
        },
      }),
      step: "settings",
      label: "Provider path inside styal's data at providerInstances[0].config.homePath",
    },
  ])(
    "refuses a $name and writes a value-free report",
    ({ seed, settings, step, label, notAdvised, needsStartup }) =>
      Effect.gen(function* () {
        const root = yield* tempRoot;
        const home = yield* makeHome(root.path);
        home.seed(project("p1", "Fixture project") + (seed ?? ""));
        if (settings) home.writeSettings(settings(home));
        expect(desktopMoveReadiness(home.userdata)).toBe(needsStartup ? "upgrade" : "ready");
        const before = treeDigest(home.styalHome);

        const error = yield* refusal(stage(home));

        if (notAdvised) expect(error.detail).not.toContain(notAdvised);
        if (seed?.includes("Busy thread")) {
          expect(error.detail).toContain("Busy thread");
          expect(error.detail.match(/Busy thread/g)?.length).toBeLessThanOrEqual(10);
        }
        const report = NodeFS.readFileSync(
          NodePath.join(stageDir(home), "move-report.txt"),
          "utf8",
        );
        expect(report).toContain(`stopped at step: ${step}`);
        expect(report).toContain(label);
        expect(report).not.toContain("private-canary");
        expect(report).not.toContain("Busy thread");
        expect(report).not.toContain(root.path);
        expect(
          NodeFS.existsSync(NodePath.join(stageDir(home), "schedules-before-stock.json")),
        ).toBe(step === "stock-shape");
        expect(treeDigest(home.styalHome)).toEqual(before);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps SQLite's own error text out of the shared report", () =>
    Effect.gen(function* () {
      const root = yield* tempRoot;
      const home = yield* makeHome(root.path);
      // A trigger can put any text, stored values included, into an error message.
      home.seed(
        project("p1", "Fixture project") +
          schedule("Nightly fixture", "succeeded") +
          "CREATE TRIGGER canary BEFORE UPDATE ON scheduled_tasks BEGIN SELECT RAISE(ABORT, 'private canary'); END;",
      );

      const error = yield* Effect.flip(stage(home));

      expect(error._tag).toBe("MoveToT3Failed");
      const report = NodeFS.readFileSync(NodePath.join(stageDir(home), "move-report.txt"), "utf8");
      expect(report).toContain("stopped at step: convert");
      expect(report).toContain("Failed: SQLite error");
      expect(report).not.toContain("canary");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("accepts an old upstream migration name that styal itself only warns about", () =>
    Effect.gen(function* () {
      const root = yield* tempRoot;
      const home = yield* makeHome(root.path);
      home.seed("UPDATE effect_sql_migrations SET name='ComposerDrafts' WHERE migration_id=44;");

      yield* stage(home);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses when styal's data changes after the snapshot, before staging ends", () =>
    Effect.gen(function* () {
      const root = yield* tempRoot;
      const home = yield* makeHome(root.path);
      const settings = NodePath.join(home.userdata, "settings.json");
      const earlier = NodePath.join(home.t3Home, ".styal-move", "earlier", "userdata");
      NodeFS.mkdirSync(earlier, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(earlier, "keep"), "previous attempt");
      const providers = NodePath.join(home.userdata, "providers");
      NodeFS.mkdirSync(providers);
      NodeFS.symlinkSync(earlier, NodePath.join(providers, "shared"), "junction");
      // Progress is reported between steps, so a write here lands after the copy was compared.
      const log = (line: string) => {
        if (line.startsWith("Snapshot taken")) NodeFS.appendFileSync(settings, " ");
      };

      const error = yield* refusal(stage(home, { log }));

      expect(error.detail).toContain("changed while it was copied");
      const report = NodeFS.readFileSync(NodePath.join(stageDir(home), "move-report.txt"), "utf8");
      expect(report).toContain("stopped at step: recheck");
      expect(error.detail).toContain("settings.json changed");
      expect(report).toContain("settings.json changed");
      expect(report).not.toContain("statev2.sqlite");
      expect(NodeFS.existsSync(NodePath.join(stageDir(home), "snapshot"))).toBe(false);
      expect(NodeFS.existsSync(NodePath.join(stageDir(home), "userdata"))).toBe(false);
      expect(NodeFS.readFileSync(NodePath.join(earlier, "keep"), "utf8")).toBe("previous attempt");
      expect(NodeFS.readFileSync(settings, "utf8")).toBe('{"projectSettingsFolded":true} ');
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("reports every changed source without exposing a linked database's path", () =>
    Effect.gen(function* () {
      const root = yield* tempRoot;
      const home = yield* makeHome(root.path);
      const target = NodePath.join(root.path, "private-canary.sqlite");
      NodeFS.renameSync(home.dbPath, target);
      NodeFS.symlinkSync(target, home.dbPath, "file");
      NodeFS.writeFileSync(target + "-wal", "");
      const log = (line: string) => {
        if (!line.startsWith("Converted:")) return;
        NodeFS.utimesSync(target, 1, 1);
        NodeFS.unlinkSync(target + "-wal");
        NodeFS.writeFileSync(home.dbPath + "-journal", "private-content");
        NodeFS.unlinkSync(NodePath.join(home.userdata, "settings.json"));
      };

      const error = yield* refusal(stage(home, { log }));

      const report = NodeFS.readFileSync(NodePath.join(stageDir(home), "move-report.txt"), "utf8");
      for (const text of [error.detail, report]) {
        expect(text).toContain("statev2.sqlite changed");
        expect(text).toContain("write-ahead log beside the linked database disappeared");
        expect(text).toContain("statev2.sqlite-journal appeared");
        expect(text).toContain("settings.json disappeared");
        expect(text).not.toContain(root.path);
        expect(text).not.toContain("private-");
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("leaves a replaced copy alone without masking the staging refusal", () =>
    Effect.gen(function* () {
      const home = yield* makeHome((yield* tempRoot).path);
      const snapshot = NodePath.join(stageDir(home), "snapshot");
      const lines: string[] = [];
      const log = (line: string) => {
        lines.push(line);
        if (line.startsWith("Could not remove all copies")) throw new Error("log closed");
        if (!line.startsWith("Converted:")) return;
        NodeFS.renameSync(snapshot, snapshot + "-moved");
        NodeFS.mkdirSync(snapshot);
        NodeFS.writeFileSync(NodePath.join(snapshot, "keep"), "another folder");
        home.writeSettings({});
      };

      const error = yield* refusal(stage(home, { log }));

      expect(error.detail).toContain("changed while it was copied");
      expect(lines.join("\n")).toContain("Could not remove all copies");
      expect(NodeFS.readFileSync(NodePath.join(snapshot, "keep"), "utf8")).toBe("another folder");
      expect(NodeFS.existsSync(NodePath.join(stageDir(home), "userdata"))).toBe(false);
      const report = NodeFS.readFileSync(NodePath.join(stageDir(home), "move-report.txt"), "utf8");
      expect(report).toContain("Could not remove all copies");
      expect(report).toContain("settings.json changed");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("skips an unknown event and restores a turn item's prompt from its stored anchor", () =>
    Effect.gen(function* () {
      const root = yield* tempRoot;
      const home = yield* makeHome(root.path);
      home.seed(
        event(1, "thread", "t1", "private-canary", { prompt: "Fixture prompt" }) +
          event(2, "thread", "t1", "turn-item.updated", {
            type: "subagent",
            id: "item",
            threadId: "t1",
            runId: null,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "running",
            title: "Fixture",
            subagentId: "n1",
            origin: "provider_native",
            driver: "claudeAgent",
            providerInstanceId: "claudeAgent",
            childThreadId: null,
            prompt: null,
            promptSequence: 1,
            progress: "",
            result: null,
            startedAt: at,
            completedAt: null,
            updatedAt: at,
          }),
      );
      const lines: string[] = [];
      yield* stage(home, { log: (line) => lines.push(line) });
      expect(lines).toContain(
        "Checking orchestration_events: 2 rows (1 skipped with unknown event types)",
      );
      expect(lines.join(" ")).not.toContain("private-canary");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("checks persisted settings with stock's file reader", () =>
    Effect.gen(function* () {
      const root = yield* tempRoot;
      const home = yield* makeHome(root.path);
      const { userdataDir } = yield* stage(home);
      const path = NodePath.join(userdataDir, "settings.json");
      const check = () => checkStockHome(userdataDir, () => {});
      for (const field of ["github", "bitbucket", "providers"]) {
        NodeFS.writeFileSync(path, JSON.stringify({ [field]: [] }));
        expect(check).toThrow("settings.json $." + field);
      }
      NodeFS.writeFileSync(
        path,
        JSON.stringify({
          responseStreamingMode: "token",
          projectSettingsOverrides: { p1: { responseStreamingMode: "token" } },
          mcpServers: { fixture: { command: "test", args: [] } },
          providerInstances: {
            legacy: { driver: "grok", config: 5 },
            future: { driver: "unknown", config: "opaque" },
            work: { driver: "codex", binaryPath: "custom" },
          },
        }),
      );
      expect(check).not.toThrow();
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
  it.effect("carries raw invalid setting values into staging and refuses the move", () =>
    Effect.gen(function* () {
      const root = yield* tempRoot;
      const home = yield* makeHome(root.path);
      home.seed(project("p1", "Fixture project"));
      const written = {
        projectSettingsFolded: true,
        defaultRuntimeMode: "not-a-mode",
        defaultProjectScripts: "not-a-list",
        providerInstances: {
          odd: "not-an-instance",
          worse: { driver: 5, environment: "x", config: 7 },
        },
        projectSettingsOverrides: { p1: { defaultRuntimeMode: 3, providerInstances: "x" }, p2: 4 },
      };
      home.writeSettings(written);

      const userdataDir = NodePath.join(stageDir(home), "userdata");
      let staged: unknown;
      const log = (line: string) => {
        if (line.includes("Provider instance"))
          staged = JSON.parse(
            NodeFS.readFileSync(NodePath.join(userdataDir, "settings.json"), "utf8"),
          );
      };

      const error = yield* refusal(stage(home, { log }));
      expect(error.report).toEqual(["settings.json $.defaultProjectScripts"]);
      expect(staged).toMatchObject({
        defaultRuntimeMode: written.defaultRuntimeMode,
        defaultProjectScripts: written.defaultProjectScripts,
        providerInstances: written.providerInstances,
        projectSettingsOverrides: { p1: written.projectSettingsOverrides.p1 },
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses a new WAL between discovery and copying", () =>
    Effect.gen(function* () {
      const root = yield* tempRoot;
      const home = yield* makeHome(root.path);
      const target = NodePath.join(root.path, "relocated");
      NodeFS.renameSync(home.userdata, target);
      NodeFS.symlinkSync(target, home.userdata, "junction");
      const error = yield* refusal(
        stage(home, {
          log: (line) => {
            if (line.startsWith("Staging in")) killedWriter(home.dbPath, project("late", "Late"));
          },
        }),
      );
      expect(error.detail).toContain("changed while it was copied");
      const report = NodeFS.readFileSync(NodePath.join(stageDir(home), "move-report.txt"), "utf8");
      expect(report).toContain("stopped at step: snapshot");
      for (const text of [error.detail, report]) {
        expect(text.match(/statev2\.sqlite-wal appeared/g)).toHaveLength(1);
        expect(text).not.toContain("linked database");
      }
      expect(NodeFS.readdirSync(stageDir(home))).toEqual(["move-report.txt"]);
      expect(NodeFS.statSync(home.dbPath + "-wal").size).toBeGreaterThan(0);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
  it.effect("keeps committed rows that exist only in the WAL of a killed server", () =>
    Effect.gen(function* () {
      const root = yield* tempRoot;
      const home = yield* makeHome(root.path);
      killedWriter(home.dbPath, project("wal", "Only in the WAL"));
      expect(NodeFS.statSync(`${home.dbPath}-wal`).size).toBeGreaterThan(0);
      // The copies must still be foldable when the source files are read-only.
      for (const file of [home.dbPath, `${home.dbPath}-wal`]) NodeFS.chmodSync(file, 0o444);
      const before = treeDigest(home.styalHome);

      const { userdataDir } = yield* stage(home);

      expect(treeDigest(home.styalHome)).toEqual(before);
      for (const file of [home.dbPath, `${home.dbPath}-wal`]) NodeFS.chmodSync(file, 0o644);
      const staged = NodePath.join(userdataDir, "statev2.sqlite");
      expect(query(staged, "SELECT title FROM projection_projects")).toEqual([
        { title: "Only in the WAL" },
      ]);
      const snapshotWal = NodePath.join(stageDir(home), "snapshot", "statev2.sqlite-wal");
      expect(NodeFS.statSync(snapshotWal, { throwIfNoEntry: false })?.size ?? 0).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.each(["file", "directory"])("finds the WAL through a %s link", (kind) =>
    Effect.gen(function* () {
      const root = yield* tempRoot;
      const home = yield* makeHome(root.path);
      const source = kind === "file" ? home.dbPath : home.userdata;
      const target = NodePath.join(root.path, "relocated");
      NodeFS.renameSync(source, target);
      NodeFS.symlinkSync(target, source, kind === "file" ? "file" : "junction");
      killedWriter(home.dbPath, project("wal", "Only in the WAL"));

      const linked = yield* refusal(stage(home, { historyToken: "include" }));
      expect(linked.report).toEqual(["Cannot include T3 conversations with linked data."]);
      const { userdataDir } = yield* stage(home);

      expect(
        query(
          NodePath.join(userdataDir, "statev2.sqlite"),
          "SELECT title FROM projection_projects",
        ),
      ).toEqual([{ title: "Only in the WAL" }]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses nonempty WALs beside both a database link and its target", () =>
    Effect.gen(function* () {
      const root = yield* tempRoot;
      const home = yield* makeHome(root.path);
      const target = NodePath.join(root.path, "elsewhere.sqlite");
      NodeFS.renameSync(home.dbPath, target);
      NodeFS.symlinkSync(target, home.dbPath, "file");
      // Two distinct directory entries are ambiguous even when they share an inode.
      NodeFS.writeFileSync(home.dbPath + "-wal", "wal");
      NodeFS.linkSync(home.dbPath + "-wal", target + "-wal");
      const error = yield* refusal(stage(home));
      expect(error.detail).toContain("beside both its link and its target");
      expect(NodeFS.existsSync(home.t3Home)).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("requires confirmation for scripts stock runs when it settles threads", () =>
    Effect.gen(function* () {
      const root = yield* tempRoot;
      const home = yield* makeHome(root.path);
      home.seed(project("p1", "Fixture project"));
      const clean = {
        id: "c",
        name: "Clean",
        command: "true",
        icon: "play",
        runOnWorktreeCreate: false,
        runOnSettle: true,
      };
      home.writeSettings({
        projectSettingsFolded: true,
        projectSettingsOverrides: { p1: { defaultProjectScripts: [clean] } },
      });

      const error = yield* refusal(stage(home));
      expect(error.detail).toContain("Fixture project: Clean");
      expect(error.report).toEqual([
        "Unconfirmed settle script at projectSettingsOverrides.p1.defaultProjectScripts[0].runOnSettle",
      ]);
      expect(NodeFS.existsSync(NodePath.join(stageDir(home), "userdata"))).toBe(false);

      NodeFS.rmSync(stageDir(home), { recursive: true });
      yield* stage(home, { allowSettleScripts: true });
      NodeFS.rmSync(stageDir(home), { recursive: true });
      home.writeSettings({
        projectSettingsFolded: true,
        defaultProjectScripts: [clean],
        projectSettingsOverrides: {
          p1: { defaultProjectScripts: [{ ...clean, runOnSettle: false }] },
        },
      });
      yield* stage(home);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses a protected provider value missing from the secret store", () =>
    Effect.gen(function* () {
      const root = yield* tempRoot;
      const home = yield* makeHome(root.path);
      const token = { name: "API_TOKEN", value: "", sensitive: true, valueRedacted: true };
      home.writeSettings({
        projectSettingsFolded: true,
        providerInstances: { claude: { driver: "claudeAgent", environment: [token] } },
      });

      const error = yield* refusal(stage(home));
      expect(error.detail).toContain("providerInstances.claude.environment.API_TOKEN");
      expect(error.report).toEqual([
        "Missing protected value at providerInstances[0].environment[0]",
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses before creating anything when the destination or database is unsafe", () =>
    Effect.gen(function* () {
      const root = yield* tempRoot;
      const home = yield* makeHome(root.path);
      const link = NodePath.join(root.path, "alias");
      NodeFS.symlinkSync(home.styalHome, link, "junction");
      // userdata relocated to another folder, with the T3 Code home inside its real location.
      const relocated = NodePath.join(root.path, "relocated");
      NodeFS.renameSync(home.userdata, relocated);
      NodeFS.symlinkSync(relocated, home.userdata, "junction");
      for (const t3Home of [
        NodePath.join(home.styalHome, "t3"),
        NodePath.join(link, "t3"),
        NodePath.join(relocated, "t3"),
      ]) {
        yield* refusal(stage(home, { t3Home }));
        expect(NodeFS.existsSync(NodePath.join(home.styalHome, "t3"))).toBe(false);
        expect(NodeFS.existsSync(NodePath.join(relocated, "t3"))).toBe(false);
      }
      NodeFS.writeFileSync(`${home.dbPath}-journal`, "unfinished");
      const journal = yield* refusal(stage(home));
      expect(journal.detail).toContain("rollback journal");
      expect(NodeFS.existsSync(home.t3Home)).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("runMoveToT3Stage", () => {
  // Not the pinned engine, so first boot refuses before starting anything.
  const runCli = (root: string, styalHome: string, policy?: ManagedPolicyDocument) =>
    runMoveToT3Stage({
      baseDir: Option.some(styalHome),
      t3Home: Option.some(NodePath.join(root, "t3")),
      allowSettleScripts: false,
      rehearsal: false,
      obtainEngine: (cacheDir) =>
        Effect.sync(() => {
          NodeFS.mkdirSync(cacheDir, { recursive: true });
          NodeFS.writeFileSync(NodePath.join(cacheDir, "engine.tar.gz"), "not the engine");
          return NodePath.join(cacheDir, "engine.tar.gz");
        }),
    }).pipe(
      Effect.provideService(HostProcess.HomeDirectory, root),
      Effect.provideService(HostProcess.Environment, {}),
      Effect.provide([ManagedPolicy.layerTest(policy), FetchHttpClient.layer, NetService.layer]),
      Effect.provideService(WindowsRegistry, { readMachineKey: () => Effect.undefined }),
      Effect.exit,
    );
  const failure = (exit: Exit.Exit<unknown, unknown>) =>
    Exit.isFailure(exit) ? String(exit.cause) : "";

  it.effect("stages only while no styal server, old or current, can be using the home", () =>
    Effect.gen(function* () {
      const root = yield* tempRoot;
      using _log = vi.spyOn(console, "log").mockImplementation(() => {});
      const home = yield* makeHome(root.path);
      const lockFile = NodePath.join(home.userdata, "server-owner.sqlite");
      const runtimeState = NodePath.join(home.userdata, "server-runtime.json");

      const held = yield* Effect.scoped(
        ServerOwnership.holdStoppedHomeLock(runtimeState).pipe(
          Effect.provide(ProcessRunner.layer),
          Effect.andThen(runCli(root.path, home.styalHome)),
        ),
      );
      expect(failure(held)).toContain("styal is running");

      // A server from before the lock records itself only here.
      NodeFS.writeFileSync(
        runtimeState,
        JSON.stringify({
          version: 1,
          pid: process.pid,
          port: 1,
          origin: "http://127.0.0.1:1",
          startedAt: "unknown",
        }),
      );
      expect(failure(yield* runCli(root.path, home.styalHome))).toContain("styal is running");
      NodeFS.rmSync(runtimeState);

      // styal reads its policy when it loads settings, so none of it would reach settings.json.
      const policy = { schemaVersion: 1 as const, organization: "Synthetic org" };
      const managed = failure(yield* runCli(root.path, home.styalHome, policy));
      expect(managed).toContain("An administrator manages styal");
      // Each platform names its own location, all under a T3Code folder.
      expect(managed.toLowerCase()).toContain("t3code");

      NodeFS.rmSync(lockFile);
      const unlocked = failure(yield* runCli(root.path, home.styalHome));
      expect(unlocked).toContain("server-owner.sqlite is missing");
      expect(unlocked).toContain("needs an empty server-owner.sqlite");
      expect(unlocked).not.toContain("Quit the styal app");
      expect(NodeFS.existsSync(lockFile)).toBe(false);
      // Only the engine cache, fetched before the lock: no staging attempt.
      expect(NodeFS.readdirSync(NodePath.join(root.path, "t3", ".styal-move"))).toEqual(["engine"]);

      NodeFS.writeFileSync(lockFile, "");
      const before = treeDigest(home.styalHome);
      const staged = failure(yield* runCli(root.path, home.styalHome));
      expect(staged).toContain("engine changed after it was checked");
      expect(treeDigest(home.styalHome)).toEqual(before);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
