// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics globalJsonInEffect:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import * as NodeCrypto from "node:crypto";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";
import { ChatAttachment, ProjectId, ThreadId } from "@t3tools/contracts";
import * as Sqlite from "@t3tools/shared/nodeSqliteClient";
import { getPhysicalFileSystem } from "@t3tools/shared/physicalFileSystemNode";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import {
  htmlRenderFromToolItem,
  mcpAppFromToolItem,
  previewRecordingIdFromToolItem,
} from "@t3tools/shared/toolOutput";
import { SAFE_IMAGE_FILE_EXTENSIONS } from "../imageMime.ts";
import { attachmentRelativePath, parseAttachmentFileExtension } from "../attachmentStore.ts";
import {
  readLegacyThreadEvents,
  projectedProjectCreatedEvent,
} from "../dataImport/LegacyImport.ts";
import { type ReadonlyDatabase } from "../dataImport/LegacyImportPreview.ts";
import { makeLegacyHistoryWriter } from "../dataImport/LegacyHistoryWriter.ts";
import { makeV2HistoryWriter, readV2SourceProjection } from "../dataImport/V2HistoryImport.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { UNIMPORTED_THREADS } from "./convert.ts";
import { MoveToT3Refusal } from "./refusal.ts";

const isRefusal = Schema.is(MoveToT3Refusal);
export function historyRefusal(cause?: unknown) {
  if (isRefusal(cause)) return cause;
  return refusalFor(
    cause instanceof Error && "code" in cause && cause.code === "ENOSPC"
      ? "disk space"
      : "incomplete or unsupported history",
  );
}
export function refusalFor(reason: string) {
  return new MoveToT3Refusal({
    detail:
      "Couldn’t safely include all selected T3 conversations (" +
      reason +
      "). Quit T3 Code and review the move again. If this continues, check disk space, missing attachments and unsupported history such as forks, or skip inclusion to keep the histories separate.",
    report: [reason],
  });
}

function requireSafe(ok: unknown, reason = "history mismatch"): asserts ok {
  if (!ok) throw refusalFor(reason);
}
const stat = (file: string) => NodeFS.lstatSync(file, { bigint: true, throwIfNoEntry: false });
const digest = (value: unknown) =>
  NodeCrypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");

const decodeAttachments = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Array(ChatAttachment)),
);
const decodeFiles = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Union([
        Schema.Tuple([Schema.String, Schema.String]),
        Schema.Tuple([Schema.String, Schema.String, Schema.String]),
      ]),
    ),
  ),
);
const manifestName = "included-files.json";
const reserved = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i;

// Stock resolves assets by ID, so a second extension can shadow even an exact metadata match.
function attachmentIndex(dir: string, side: "source" | "destination") {
  const folder = NodePath.join(dir, "attachments");
  const entries = new Map<string, string | null>();
  if (stat(folder)) {
    requireSafe(stat(folder)?.isDirectory(), "unsafe attachment folder");
    for (const name of NodeFS.readdirSync(folder)) {
      const key = NodePath.parse(name).name.toLowerCase();
      entries.set(key, entries.has(key) ? null : name);
    }
  }
  return (id: string, expected?: string, recorded?: string) => {
    requireSafe(/^[\w-]+$/.test(id) && !reserved.test(id), "unsafe attachment ID");
    const entry = entries.get(id.toLowerCase());
    requireSafe(entry !== null, "ambiguous attachment");
    let nested: string | undefined;
    if (entry === id && side === "source") {
      const sub = NodePath.join(folder, id);
      requireSafe(stat(sub)?.isDirectory(), "unsafe attachment directory");
      const names = NodeFS.readdirSync(sub);
      requireSafe(names.length === 1, "ambiguous attachment");
      nested = names[0]!;
      // The legacy image writer kept the display name but stored JPEGs with a .jpg suffix.
      const legacyJpeg =
        expected === id + ".jpg" &&
        recorded !== undefined &&
        /\.jpeg$/i.test(recorded) &&
        nested === recorded.slice(0, -5) + ".jpg" &&
        Buffer.byteLength(nested) <= 180;
      requireSafe(
        (recorded === undefined || nested === recorded || legacyJpeg) &&
          !/[<>:"/\\|?*\p{Cc}]/u.test(nested) &&
          !reserved.test(nested) &&
          !/^[. ]|[. ]$/.test(nested),
        "unsafe attachment filename",
      );
    }
    const ext = NodePath.extname(nested ?? entry ?? "").toLowerCase();
    const name = expected ?? id + ext;
    const encoded = parseAttachmentFileExtension(id);
    const suffix = NodePath.extname(name);
    requireSafe(
      name === id + suffix &&
        /^\.[a-z0-9]{1,10}$/.test(suffix) &&
        (encoded
          ? suffix === "." + encoded
          : SAFE_IMAGE_FILE_EXTENSIONS.has(suffix) || suffix === ".bin"),
      "unsupported attachment extension",
    );
    if (nested !== undefined) {
      requireSafe(
        ext === suffix || (suffix === ".jpg" && ext === ".jpeg"),
        "attachment extension mismatch",
      );
    } else {
      requireSafe(
        entry === name || (side === "destination" && entry === undefined),
        "missing or conflicting attachment",
      );
    }
    return {
      name,
      nested,
      path: nested === undefined ? NodePath.join(folder, name) : NodePath.join(folder, id, nested),
    };
  };
}

export function fileHash(file: string, expectedSize?: number) {
  const before = stat(file);
  requireSafe(
    before &&
      before.isFile() &&
      before.nlink === 1n &&
      (expectedSize === undefined || before.size === BigInt(expectedSize)),
    "missing or unsafe attachment",
  );
  const fd = NodeFS.openSync(file, NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NOFOLLOW ?? 0));
  try {
    const opened = NodeFS.fstatSync(fd, { bigint: true });
    requireSafe(opened.dev === before.dev && opened.ino === before.ino);
    const hash = NodeCrypto.createHash("sha256");
    const chunk = Buffer.allocUnsafe(65536);
    for (;;) {
      const n = NodeFS.readSync(fd, chunk);
      if (!n) break;
      hash.update(chunk.subarray(0, n));
    }
    requireSafe(stat(file)?.ctimeNs === before.ctimeNs);
    return hash.digest("hex");
  } finally {
    NodeFS.closeSync(fd);
  }
}

function selectedFiles(
  db: NodeSqlite.DatabaseSync,
  dir: string,
  v2: boolean,
  ids: ReadonlySet<string>,
) {
  const resolve = attachmentIndex(dir, "source");
  const files = new Map<string, ReturnType<typeof decodeFiles>[number]>();
  function add(id: string, expected?: string, recorded?: string, size?: number) {
    const { name, nested, path } = resolve(id, expected, recorded);
    const previous = files.get(id);
    if (previous) {
      requireSafe(
        previous[0] === name &&
          previous[2] === nested &&
          (size === undefined || stat(path)?.size === BigInt(size)),
        "conflicting attachment references",
      );
      return;
    }
    const hash = fileHash(path, size);
    files.set(id, nested === undefined ? [name, hash] : [name, hash, nested]);
  }
  const queries = v2
    ? [
        `SELECT t.thread_id,a.value AS refs FROM orchestration_v2_projection_turn_items t,json_each(t.payload_json,'$.questionAnswer.attachmentsByQuestionId') a WHERE t.type='user_input_request'`,
        ...["messages", "turn_items"].map(
          (suffix) =>
            `SELECT thread_id,json_extract(payload_json,'$.attachments') AS refs FROM orchestration_v2_projection_${suffix} WHERE json_array_length(payload_json,'$.attachments')>0`,
        ),
      ]
    : [
        "SELECT thread_id,attachments_json AS refs FROM projection_thread_messages WHERE attachments_json IS NOT NULL AND attachments_json!='[]'",
      ];
  for (const query of queries)
    for (const row of db.prepare(query).iterate()) {
      if (!ids.has(String(row.thread_id))) continue;
      for (const a of decodeAttachments(row.refs)) {
        const name = attachmentRelativePath(a);
        requireSafe(name, "unsupported attachment");
        add(a.id, name, a.name, a.sizeBytes);
      }
    }
  if (v2)
    for (const row of db
      .prepare(
        "SELECT thread_id,payload_json FROM orchestration_v2_projection_turn_items WHERE type='dynamic_tool'",
      )
      .iterate()) {
      if (!ids.has(String(row.thread_id))) continue;
      const item = JSON.parse(String(row.payload_json));
      for (const attachmentId of [
        htmlRenderFromToolItem(item)?.attachmentId,
        mcpAppFromToolItem(item)?.attachmentId,
        previewRecordingIdFromToolItem(item),
      ]) {
        if (!attachmentId) continue;
        add(attachmentId);
      }
    }
  return [...files.values()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

export function verifyIncludedFiles(
  dir: string,
  userdata: string,
  stageDir: string,
  token: string,
) {
  requireSafe(historySource(dir)?.stamp === token.slice(0, 64));
  const file = NodePath.join(stageDir, manifestName);
  requireSafe(stat(file)?.isFile());
  const files = decodeFiles(NodeFS.readFileSync(file, "utf8"));
  requireSafe(digest(files) === token.slice(128));
  const source = attachmentIndex(dir, "source");
  const target = attachmentIndex(userdata, "destination");
  for (const [name, hash, nested] of files) {
    const id = NodePath.parse(name).name;
    const from = source(id, name, nested);
    requireSafe(
      from.nested === nested &&
        fileHash(target(id, name).path) === hash &&
        fileHash(from.path) === hash,
    );
  }
  requireSafe(historySource(dir)?.stamp === token.slice(0, 64));
}

function databaseStamp(file: string) {
  requireSafe(!stat(file + "-journal"));
  return [file, file + "-wal"].map((name) => {
    const s = stat(name);
    if (!s) return null;
    requireSafe(s.isFile() && s.nlink === 1n);
    return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].map(String);
  });
}

export function historySource(dir: string) {
  requireSafe(stat(dir)?.isDirectory());
  const files = ["statev2.sqlite", "state-v2.sqlite", "state.sqlite"].map((name) =>
    NodePath.join(dir, name),
  );
  const file = files.find((name) => stat(name));
  if (!file) {
    requireSafe(files.every((name) => !stat(name + "-wal") && !stat(name + "-journal")));
    return;
  }
  const stamp = databaseStamp(file);
  const attachments = NodePath.join(dir, "attachments");
  const folder = stat(attachments);
  requireSafe(!folder || folder.isDirectory());
  return {
    file,
    stamp: digest([NodePath.basename(file), stamp, folder?.mtimeNs.toString()]),
    bytes: Number(stamp[0]?.[2]) + Number(stamp[1]?.[2] ?? 0),
  };
}

// SQLite can create shared memory even on a read-only open. Recover WAL only on private copies.
function openCopy(file: string, tmp: string) {
  const main = stat(file);
  requireSafe(main && main.isFile() && !stat(file + "-journal"));
  const wal = stat(file + "-wal");
  if (wal?.size) {
    requireSafe(wal.isFile());
    const { bavail, bsize } = NodeFS.statfsSync(tmp, { bigint: true });
    // Recovery can grow the main copy while the copied WAL still exists.
    requireSafe(
      bavail * bsize >= main.size + 2n * wal.size + 64n * 1024n * 1024n,
      "not enough free space for a temporary database copy",
    );
    const copy = NodePath.join(tmp, NodeFS.readdirSync(tmp).length + ".sqlite");
    for (const suffix of ["", "-wal"]) {
      requireSafe(stat(file + suffix)?.isFile());
      NodeFS.copyFileSync(
        file + suffix,
        copy + suffix,
        NodeFS.constants.COPYFILE_FICLONE | NodeFS.constants.COPYFILE_EXCL,
      );
    }
    return new NodeSqlite.DatabaseSync(copy);
  }
  const url = NodeURL.pathToFileURL(file);
  url.search = "immutable=1";
  return new NodeSqlite.DatabaseSync(url, { readOnly: true });
}

function selection(
  source: NodeSqlite.DatabaseSync,
  target: NodeSqlite.DatabaseSync,
  stamp: string,
  dir: string,
) {
  const version = Number(
    source.prepare("SELECT max(migration_id) AS n FROM effect_sql_migrations").get()?.n,
  );
  const v2 = !!source
    .prepare(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='orchestration_v2_projection_threads'",
    )
    .get();
  requireSafe(
    v2 ? version >= 55 && version <= 135 : version >= 52 && version <= 54,
    "unsupported database version",
  );
  const table = v2 ? "orchestration_v2_projection_threads" : "projection_threads";
  const existing = new Set(
    target
      .prepare("SELECT thread_id FROM orchestration_v2_projection_threads")
      .all()
      .map((row) => String(row.thread_id)),
  );
  if (v2) {
    for (const table of ["projection_threads", "orchestration_v2_legacy_imports"])
      requireSafe(
        source.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table),
        "incomplete V2 schema",
      );
    requireSafe(!source.prepare(UNIMPORTED_THREADS + " AND t.deleted_at IS NULL LIMIT 1").get());
    for (const suffix of ["messages", "turn_items", "runs", "provider_threads"]) {
      requireSafe(
        source
          .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")
          .get("orchestration_v2_projection_" + suffix),
      );
    }
  }
  const projects = target
    .prepare("SELECT project_id,workspace_root,deleted_at FROM projection_projects")
    .all();
  const groups = new Map<ProjectId, { target: ProjectId; fresh: boolean; ids: ThreadId[] }>();
  let threads = 0;
  for (const row of source
    .prepare(
      `SELECT t.thread_id,t.project_id,p.workspace_root FROM ${table} t LEFT JOIN projection_projects p ON p.project_id=t.project_id AND p.deleted_at IS NULL WHERE t.deleted_at IS NULL ORDER BY t.thread_id`,
    )
    .iterate()) {
    if (existing.has(String(row.thread_id))) continue;
    requireSafe(
      typeof row.workspace_root === "string" && row.workspace_root.length,
      "missing or deleted project",
    );
    requireSafe(typeof row.project_id === "string" && typeof row.thread_id === "string");
    const id = ProjectId.make(row.project_id);
    let group = groups.get(id);
    if (!group) {
      const root = (value: unknown) => NodePath.normalize(String(value)).replace(/[\\/]+$/, "");
      const workspace = root(row.workspace_root);
      const matches = projects.filter(
        (p) => p.project_id === id || (!p.deleted_at && root(p.workspace_root) === workspace),
      );
      const match = matches[0];
      requireSafe(
        matches.length <= 1 &&
          (!match || (!match.deleted_at && root(match.workspace_root) === workspace)),
        "project collision",
      );
      group = {
        target: match ? ProjectId.make(String(match.project_id)) : id,
        fresh: !match,
        ids: [],
      };
      groups.set(id, group);
      if (!match)
        projects.push({ project_id: id, workspace_root: row.workspace_root, deleted_at: null });
    }
    group.ids.push(ThreadId.make(String(row.thread_id)));
    threads++;
  }
  const ids = new Set<string>([...groups.values()].flatMap((g) => g.ids));
  const files = selectedFiles(source, dir, v2, ids);
  return {
    v2,
    groups,
    files,
    summary: { threads, projects: groups.size, token: stamp + digest([...groups]) + digest(files) },
  };
}

export function previewHistory(stateDir: string, t3Home: string) {
  const dir = NodePath.join(t3Home, "userdata");
  const info = historySource(dir);
  if (!info) return { threads: 0, projects: 0, token: "" };
  const tmp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "move-history-"));
  try {
    using source = openCopy(info.file, tmp);
    const targetFile = NodePath.join(stateDir, "statev2.sqlite");
    requireSafe(stat(stateDir)?.isDirectory());
    const before = digest(databaseStamp(targetFile));
    using target = openCopy(targetFile, tmp);
    const { summary } = selection(source, target, info.stamp, dir);
    requireSafe(before === digest(databaseStamp(targetFile)));
    requireSafe(historySource(dir)?.stamp === info.stamp);
    return summary;
  } finally {
    getPhysicalFileSystem().rmSync(tmp, { recursive: true, force: true });
  }
}

export async function includeHistory(
  snapshot: string,
  t3Home: string,
  token: string,
  userdata: string,
) {
  const dir = NodePath.join(t3Home, "userdata");
  const info = historySource(dir);
  requireSafe(info);
  const tmp = NodeFS.mkdtempSync(NodePath.join(NodePath.dirname(snapshot), "history-"));
  try {
    using source = openCopy(info.file, tmp);
    const plan = (() => {
      using db = new NodeSqlite.DatabaseSync(snapshot);
      return selection(source, db, info.stamp, dir);
    })();
    requireSafe(
      plan.summary.token === token && plan.summary.threads > 0,
      "selection or attachments changed",
    );
    const runtime = source
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='provider_session_runtime'")
      .get();
    if (!plan.v2) {
      const provenance = /fork|transfer|lineage|parent_?thread|source_?thread/i;
      requireSafe(
        !source
          .prepare(
            "SELECT name FROM pragma_table_info('projection_threads') UNION SELECT name FROM sqlite_master WHERE type='table'",
          )
          .all()
          .some((row) => provenance.test(String(row.name))),
        "legacy fork or transfer schema",
      );
    }
    const reader = {
      iterate: (s: string, id: string) => source.prepare(s).iterate(id),
      exec: (s) => source.exec(s),
      all: (s, args = []) => source.prepare(s).all(...args),
      close: () => source.close(),
    } satisfies ReadonlyDatabase & { iterate: (sql: string, id: string) => Iterable<unknown> };
    const fresh: ProjectId[] = [];
    const src = attachmentIndex(dir, "source");
    const dest = attachmentIndex(userdata, "destination");
    for (const [name, hash, nested] of plan.files) {
      const id = NodePath.parse(name).name;
      const file = src(id, name, nested);
      requireSafe(file.nested === nested);
      const from = file.path;
      NodeFS.mkdirSync(NodePath.join(userdata, "attachments"), { recursive: true });
      const to = dest(id, name).path;
      requireSafe(stat(from)?.isFile(), "missing attachment");
      if (!stat(to)) NodeFS.copyFileSync(from, to, NodeFS.constants.COPYFILE_EXCL);
      requireSafe(fileHash(to) === hash, "attachment collision");
    }
    const stores = Layer.mergeAll(EventStore.layer, ProjectionStore.layer);
    await Effect.runPromise(
      Effect.gen(function* () {
        const writeLegacy = yield* makeLegacyHistoryWriter;
        const writeV2 = yield* makeV2HistoryWriter;
        const sql = yield* SqlClient.SqlClient;
        // Projection writes can upsert globally keyed rows. Never replace another thread's history.
        const tables = yield* sql<{
          name: string;
        }>`SELECT name FROM sqlite_master WHERE type='table' AND (name GLOB 'orchestration_v2_projection_*' OR name IN ('styal_projection_legacy_turn_usage','orchestration_v2_turn_item_positions')) AND EXISTS(SELECT 1 FROM pragma_table_info(sqlite_master.name) WHERE name='thread_id')`;
        yield* sql`CREATE TEMP TABLE existing_threads AS SELECT thread_id FROM orchestration_v2_projection_threads`;
        yield* sql`CREATE UNIQUE INDEX temp.existing_id ON existing_threads(thread_id)`;
        for (const { name } of tables) {
          requireSafe(/^\w+$/.test(name));
          yield* sql.unsafe(
            `CREATE TEMP TRIGGER guard_${name} BEFORE UPDATE ON ${name} WHEN OLD.thread_id IS NULL OR OLD.thread_id IS NOT NEW.thread_id OR OLD.thread_id IN existing_threads BEGIN SELECT RAISE(ABORT,'History collision'); END`,
          );
        }
        yield* sql`CREATE TEMP TRIGGER guard_projects BEFORE UPDATE ON projection_projects BEGIN SELECT RAISE(ABORT,'Project collision'); END`;
        yield* sql`PRAGMA journal_mode=WAL`;
        yield* sql`PRAGMA synchronous=NORMAL`;
        yield* sql`PRAGMA wal_autocheckpoint=512`;
        for (const [id, group] of plan.groups) {
          if (group.fresh) {
            yield* writeLegacy([projectedProjectCreatedEvent(reader, id, true)]);
            fresh.push(id);
          }

          for (const threadId of group.ids) {
            if (plan.v2) {
              const p = yield* Effect.try({
                try: () => readV2SourceProjection(reader, threadId, true),
                catch: () => refusalFor("unsupported V2 record or turn item"),
              });
              // The regular importer settles live work. Move must not present a partial reply as complete.
              requireSafe(
                p.messages.every((message) => !message.streaming) &&
                  p.turnItems.every(
                    (item) =>
                      item.type !== "assistant_message" ||
                      (!item.streaming &&
                        ["completed", "cancelled", "failed", "interrupted"].includes(item.status)),
                  ) &&
                  !source
                    .prepare(`SELECT 1 FROM orchestration_v2_projection_messages WHERE thread_id=? AND streaming IS NOT 0
                  UNION ALL SELECT 1 FROM orchestration_v2_projection_turn_items WHERE thread_id=? AND type='assistant_message'
                  AND status NOT IN ('completed','cancelled','failed','interrupted') LIMIT 1`)
                    .get(threadId, threadId),
                "unfinished V2 message or assistant reply",
              );
              const row = source
                .prepare("SELECT * FROM orchestration_v2_projection_threads WHERE thread_id=?")
                .get(threadId);
              requireSafe(row && row.fork_run_ids_json == null, "unsupported fork history");
              requireSafe(
                row.active_provider_thread_id === p.thread.activeProviderThreadId,
                "inconsistent provider identity",
              );
              requireSafe(
                p.thread.id === threadId &&
                  p.thread.projectId === id &&
                  !p.thread.deletedAt &&
                  !p.thread.forkedFrom &&
                  !p.thread.forkHistoryMaterialized &&
                  !p.contextTransfers.length,
                "fork, transfer or mismatched thread",
              );
              for (const rows of [
                p.messages,
                p.runs,
                p.attempts,
                p.nodes,
                p.providerTurns,
                p.providerThreads,
                p.turnItems,
                p.plans,
                p.checkpoints,
                p.checkpointScopes,
                p.contextHandoffs,
                p.subagents,
              ])
                for (const row of rows)
                  if ("threadId" in row) requireSafe(row.threadId === threadId);
              const nodes = new Set(p.nodes.map((n) => n.id));
              const providers = new Set(p.providerThreads.map((t) => t.id));
              const runs = new Set(p.runs.map((r) => r.id));
              requireSafe(
                p.turnItems.every((item) => item.runId === null || runs.has(item.runId)) &&
                  !source
                    .prepare(`SELECT 1 FROM orchestration_v2_projection_turn_items i
                  WHERE i.thread_id=? AND i.run_id IS NOT NULL AND NOT EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_runs r
                    WHERE r.run_id=i.run_id AND r.thread_id=i.thread_id
                  ) LIMIT 1`)
                    .get(threadId),
                "turn item run ownership",
              );
              for (const t of p.providerThreads)
                requireSafe(
                  !t.forkedFrom &&
                    (t.appThreadId === threadId ||
                      (t.appThreadId === null && t.ownerNodeId && nodes.has(t.ownerNodeId))),
                  "provider ownership or fork",
                );
              for (const a of p.attempts)
                requireSafe(
                  runs.has(a.runId) && nodes.has(a.rootNodeId) && providers.has(a.providerThreadId),
                  "run ownership",
                );
              for (const t of p.providerTurns)
                requireSafe(
                  nodes.has(t.nodeId) && providers.has(t.providerThreadId),
                  "turn ownership",
                );
              requireSafe(
                !p.thread.activeProviderThreadId || providers.has(p.thread.activeProviderThreadId),
                "missing provider",
              );
              yield* writeV2(p, group.target, new Set(), false, true);
              const items = yield* sql<{
                turn_item_id: string;
              }>`SELECT turn_item_id FROM orchestration_v2_projection_turn_items WHERE thread_id=${threadId} ORDER BY ordinal,turn_item_id`;
              requireSafe(
                items.length === p.turnItems.length &&
                  items.every((item, i) => item.turn_item_id === p.turnItems[i]?.id),
                "turn item order",
              );
              const current = yield* sql<{
                id: string | null;
              }>`SELECT active_provider_thread_id AS id FROM orchestration_v2_projection_threads WHERE thread_id=${threadId}`;
              requireSafe(current[0]?.id === p.thread.activeProviderThreadId, "provider identity");
            } else {
              const origin = source
                .prepare(
                  `SELECT e.payload_json,t.title FROM orchestration_events e JOIN projection_threads t ON t.thread_id=e.stream_id
                    WHERE e.aggregate_kind='thread' AND e.stream_id=? AND e.event_type='thread.created'`,
                )
                .get(threadId);
              requireSafe(
                origin &&
                  !Object.keys(JSON.parse(String(origin.payload_json))).some((key) =>
                    /fork|transfer|lineage|parentThread|sourceThread/i.test(key),
                  ),
                "legacy fork or transfer",
              );
              requireSafe(typeof origin.title === "string", "missing legacy title");
              const { events, continuation } = yield* Effect.try({
                try: () => readLegacyThreadEvents(reader, id, threadId, group.target),
                catch: () => refusalFor("unsupported legacy events or continuation"),
              });
              if (runtime && !continuation)
                requireSafe(
                  !source
                    .prepare(
                      "SELECT 1 FROM provider_session_runtime WHERE thread_id=? AND resume_cursor_json IS NOT NULL",
                    )
                    .get(threadId),
                  "unsupported provider continuation",
                );
              for (const e of events)
                requireSafe(
                  "threadId" in e.payload && e.payload.threadId === threadId,
                  "event ownership",
                );
              // V1 breaks timestamp ties by message ID, independently of the last streaming delta.
              const transcriptOrder = new Map<string, number>();
              for (const row of source
                .prepare(
                  "SELECT message_id,is_streaming FROM projection_thread_messages WHERE thread_id=? ORDER BY created_at,message_id",
                )
                .iterate(threadId)) {
                requireSafe(row.is_streaming === 0, "unfinished legacy message");
                transcriptOrder.set(String(row.message_id), transcriptOrder.size);
              }
              yield* writeLegacy(events, {
                transcript: { title: origin.title, order: transcriptOrder },
                ...(continuation ? { continuation } : {}),
              });
              if (continuation) {
                const provider =
                  yield* sql`SELECT 1 FROM orchestration_v2_projection_threads t JOIN orchestration_v2_projection_provider_threads p ON p.provider_thread_id=t.active_provider_thread_id AND t.thread_id=p.thread_id WHERE t.thread_id=${threadId}`;
                requireSafe(provider.length, "legacy provider continuation");
              }
            }
            const rows = yield* sql<{
              archived_at: string | null;
            }>`SELECT archived_at FROM orchestration_v2_projection_threads WHERE thread_id=${threadId} AND project_id=${group.target} AND deleted_at IS NULL`;
            requireSafe(rows.length === 1);
            const table = plan.v2 ? "orchestration_v2_projection_threads" : "projection_threads";
            requireSafe(
              rows[0]?.archived_at ===
                source.prepare(`SELECT archived_at FROM ${table} WHERE thread_id=?`).get(threadId)
                  ?.archived_at,
              "archive mismatch",
            );
            const written = yield* sql<{
              message_id: string;
              payload_json: string;
            }>`SELECT message_id,payload_json FROM orchestration_v2_projection_messages WHERE thread_id=${threadId}`;
            const messages = new Map(written.map((row) => [row.message_id, row.payload_json]));
            if (plan.v2) {
              const ids = source
                .prepare(
                  "SELECT message_id FROM orchestration_v2_projection_messages WHERE thread_id=?",
                )
                .all(threadId);
              requireSafe(
                ids.length === messages.size &&
                  ids.every((row) => messages.has(String(row.message_id))),
              );
            } else {
              const timeline = yield* sql<{
                turn_item_id: string;
                type: string;
                text: string;
                status: string;
              }>`
                SELECT turn_item_id,type,status,CASE WHEN type='system_notice' THEN json_extract(payload_json,'$.message') ELSE json_extract(payload_json,'$.text') END AS text
                FROM orchestration_v2_projection_turn_items WHERE thread_id=${threadId}
                  AND type IN ('user_message','assistant_message','reasoning','system_notice')
                  AND turn_item_id NOT GLOB 'import:v1:activity:*'
                ORDER BY ordinal,turn_item_id`;
              let index = 0;
              for (const row of source
                .prepare(
                  "SELECT message_id,role,text,attachments_json FROM projection_thread_messages WHERE thread_id=? ORDER BY created_at,message_id",
                )
                .iterate(threadId)) {
                const key = String(row.message_id);
                const item = timeline[index++];
                const special = row.role === "reasoning" || row.role === "system";
                requireSafe(
                  item &&
                    item.turn_item_id ===
                      (special ? "import:v1:item:" : "migration:v1:turn-item:") + key &&
                    item.type ===
                      (row.role === "system"
                        ? "system_notice"
                        : row.role === "reasoning"
                          ? "reasoning"
                          : String(row.role) + "_message") &&
                    item.status === "completed" &&
                    item.text === row.text,
                  "legacy transcript order or content mismatch",
                );
                if (row.role === "reasoning") {
                  requireSafe(!decodeAttachments(row.attachments_json ?? "[]").length);
                } else {
                  const json = messages.get(key);
                  requireSafe(json, "missing legacy message");
                  const m = JSON.parse(json);
                  requireSafe(
                    m.role === row.role &&
                      m.text === row.text &&
                      digest(m.attachments) ===
                        digest(decodeAttachments(row.attachments_json ?? "[]")),
                    "legacy message or attachment mismatch",
                  );
                  messages.delete(key);
                }
              }
              requireSafe(
                !messages.size && index === timeline.length,
                "legacy transcript mismatch",
              );
            }
          }
        }
        const checkpoint = yield* sql<{ busy: number }>`PRAGMA wal_checkpoint(TRUNCATE)`;
        requireSafe(checkpoint[0]?.busy === 0, "snapshot checkpoint");
      }).pipe(
        Effect.provide(
          EventSink.layer.pipe(
            Layer.provideMerge(stores),
            Layer.provideMerge(Sqlite.layer({ filename: snapshot })),
          ),
        ),
      ),
    );
    requireSafe(historySource(dir)?.stamp === info.stamp);
    requireSafe(!stat(snapshot + "-wal")?.size, "snapshot WAL");
    NodeFS.writeFileSync(
      NodePath.join(NodePath.dirname(userdata), manifestName),
      JSON.stringify(plan.files),
      { flag: "wx", mode: 0o600 },
    );
    return fresh;
  } finally {
    getPhysicalFileSystem().rmSync(tmp, { recursive: true, force: true });
  }
}
