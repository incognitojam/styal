// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics globalJsonInEffect:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import * as NodeCrypto from "node:crypto";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";
import { ProjectId, ThreadId } from "@t3tools/contracts";
import * as Sqlite from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { attachmentRelativePath } from "../attachmentStore.ts";
import {
  inspectSelectedProjects,
  prepareThreadEvents,
  projectedProjectCreatedEvent,
} from "../dataImport/LegacyImport.ts";
import {
  emptyLegacyImportDestinationState,
  type ReadonlyDatabase,
} from "../dataImport/LegacyImportPreview.ts";
import { makeLegacyHistoryWriter } from "../dataImport/LegacyHistoryWriter.ts";
import { makeV2HistoryWriter, readV2SourceProjection } from "../dataImport/V2HistoryImport.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { UNIMPORTED_THREADS } from "./convert.ts";
import { MoveToT3Refusal } from "./refusal.ts";

export function historyRefusal() {
  return new MoveToT3Refusal({
    detail:
      "Couldn’t safely include all selected T3 conversations. Quit T3 Code and review the move again. If this continues, check disk space, missing attachments and unsupported history such as forks, or skip inclusion to keep the histories separate.",
    report: ["T3 conversation inclusion failed"],
  });
}
function requireSafe(ok: unknown): asserts ok {
  if (!ok) throw historyRefusal();
}
const stat = (file: string) => NodeFS.lstatSync(file, { bigint: true, throwIfNoEntry: false });
const digest = (value: unknown) =>
  NodeCrypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");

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
  const stamp = [file, file + "-wal"].map((name) => {
    const s = stat(name);
    if (!s) return null;
    requireSafe(s.isFile() && s.nlink === 1n);
    return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].map(String);
  });
  requireSafe(!stat(file + "-journal"));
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
  requireSafe(stat(file)?.isFile() && !stat(file + "-journal"));
  if (stat(file + "-wal")?.size) {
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
) {
  const version = Number(
    source.prepare("SELECT max(migration_id) AS n FROM effect_sql_migrations").get()?.n,
  );
  const v2 = !!source
    .prepare(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='orchestration_v2_projection_threads'",
    )
    .get();
  requireSafe(v2 ? version >= 55 && version <= 135 : version >= 52 && version <= 54);
  const table = v2 ? "orchestration_v2_projection_threads" : "projection_threads";
  const existing = new Set(
    target
      .prepare("SELECT thread_id FROM orchestration_v2_projection_threads")
      .all()
      .map((row) => String(row.thread_id)),
  );
  if (v2) {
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
    requireSafe(typeof row.workspace_root === "string" && row.workspace_root.length);
    requireSafe(typeof row.project_id === "string" && typeof row.thread_id === "string");
    const id = ProjectId.make(row.project_id);
    let group = groups.get(id);
    if (!group) {
      const matches = projects.filter(
        (p) => p.project_id === id || p.workspace_root === row.workspace_root,
      );
      const match = matches[0];
      requireSafe(
        matches.length <= 1 &&
          (!match || (!match.deleted_at && match.workspace_root === row.workspace_root)),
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
  return {
    existing,
    v2,
    groups,
    summary: { threads, projects: groups.size, token: stamp + digest([...groups]) },
  };
}

export function previewHistory(stateDir: string, t3Home: string) {
  const dir = NodePath.join(t3Home, "userdata");
  const info = historySource(dir);
  if (!info) return { threads: 0, projects: 0, token: "" };
  const tmp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "move-history-"));
  try {
    using source = openCopy(info.file, tmp);
    using target = openCopy(NodePath.join(stateDir, "statev2.sqlite"), tmp);
    const { summary } = selection(source, target, info.stamp);
    requireSafe(historySource(dir)?.stamp === info.stamp);
    return summary;
  } finally {
    NodeFS.rmSync(tmp, { recursive: true, force: true });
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
      return selection(source, db, info.stamp);
    })();
    requireSafe(plan.summary.token === token && plan.summary.threads > 0);
    const reader: ReadonlyDatabase = {
      exec: (s) => source.exec(s),
      all: (s, args = []) => source.prepare(s).all(...args),
      close: () => source.close(),
    };
    const legacy = plan.v2
      ? []
      : inspectSelectedProjects(reader, new Set(plan.groups.keys()), {
          ...emptyLegacyImportDestinationState(),
          threadIds: plan.existing,
        });
    const fresh: ProjectId[] = [];
    const attachments = new Map<string, number>();
    const copy = (name: string | null, size: number) => {
      requireSafe(
        name &&
          /^[\w-][\w.-]*[\w-]$/.test(name) &&
          !/^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(name),
      );
      if (attachments.has(name)) {
        requireSafe(attachments.get(name) === size);
        return;
      }
      const from = NodePath.join(dir, "attachments");
      const to = NodePath.join(userdata, "attachments");
      requireSafe(stat(from)?.isDirectory());
      NodeFS.mkdirSync(to, { recursive: true });
      requireSafe(stat(to)?.isDirectory());
      const file = NodePath.join(from, name);
      const before = stat(file);
      requireSafe(before && before.isFile() && before.nlink === 1n && before.size === BigInt(size));
      const target = NodePath.join(to, name);
      requireSafe(!stat(target));
      NodeFS.copyFileSync(file, target, NodeFS.constants.COPYFILE_EXCL);
      requireSafe(stat(target)?.size === before.size && stat(file)?.ctimeNs === before.ctimeNs);
      attachments.set(name, size);
    };
    const stores = Layer.mergeAll(EventStore.layer, ProjectionStore.layer);
    await Effect.runPromise(
      Effect.gen(function* () {
        const writeLegacy = yield* makeLegacyHistoryWriter;
        const writeV2 = yield* makeV2HistoryWriter;
        const sql = yield* SqlClient.SqlClient;
        // Projection writes can upsert globally keyed rows. Never replace another thread's history.
        const tables = yield* sql<{
          name: string;
        }>`SELECT name FROM sqlite_master WHERE type='table' AND name GLOB 'orchestration_v2_projection_*' AND EXISTS(SELECT 1 FROM pragma_table_info(sqlite_master.name) WHERE name='thread_id')`;
        yield* sql`CREATE TEMP TABLE existing_threads AS SELECT thread_id FROM orchestration_v2_projection_threads`;
        yield* sql`CREATE UNIQUE INDEX temp.existing_id ON existing_threads(thread_id)`;
        for (const { name } of tables) {
          requireSafe(/^\w+$/.test(name));
          yield* sql.unsafe(
            `CREATE TEMP TRIGGER guard_${name} BEFORE UPDATE ON ${name} WHEN OLD.thread_id IS NOT NEW.thread_id OR OLD.thread_id IN existing_threads BEGIN SELECT RAISE(ABORT,'History collision'); END`,
          );
        }
        yield* sql.withTransaction(
          Effect.gen(function* () {
            for (const [id, group] of plan.groups) {
              if (group.fresh) {
                const event = projectedProjectCreatedEvent(reader, id);
                requireSafe(event.type === "project.created");
                yield* writeLegacy([
                  {
                    ...event,
                    payload: {
                      ...event.payload,
                      scripts: [],
                      additionalInstructions: null,
                      defaultModelSelection: null,
                      faviconPath: null,
                      projectIcon: null,
                      repositoryIdentity: null,
                    },
                  },
                ]);
                fresh.push(id);
              }
              const project = legacy.find((p) => p.projectId === id);
              for (const threadId of group.ids) {
                if (plan.v2) {
                  const p = readV2SourceProjection(reader, threadId);
                  requireSafe(
                    p.thread.id === threadId &&
                      p.thread.projectId === id &&
                      !p.thread.deletedAt &&
                      !p.thread.forkedFrom &&
                      !p.thread.forkHistoryMaterialized &&
                      !p.contextTransfers.length,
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
                  for (const m of [...p.messages, ...p.turnItems])
                    if ("attachments" in m)
                      for (const a of m.attachments ?? [])
                        copy(attachmentRelativePath(a), a.sizeBytes);
                  yield* writeV2(p, group.target);
                } else {
                  requireSafe(project);
                  const events = prepareThreadEvents({
                    plan: project,
                    targetProjectId: group.target,
                    threadId,
                    includeProject: false,
                    unavailableAttachmentPaths: new Set(),
                  });
                  for (const e of events) {
                    requireSafe("threadId" in e.payload && e.payload.threadId === threadId);
                    if (e.type === "thread.message-sent" && "attachments" in e.payload)
                      for (const a of e.payload.attachments ?? [])
                        copy(attachmentRelativePath(a), a.sizeBytes);
                  }
                  yield* writeLegacy(events);
                }
                const rows =
                  yield* sql`SELECT 1 FROM orchestration_v2_projection_threads WHERE thread_id=${threadId} AND project_id=${group.target} AND deleted_at IS NULL`;
                requireSafe(rows.length === 1);
                const messages = source
                  .prepare(
                    plan.v2
                      ? "SELECT message_id FROM orchestration_v2_projection_messages WHERE thread_id=?"
                      : "SELECT message_id FROM projection_thread_messages WHERE thread_id=? AND role != 'reasoning'",
                  )
                  .all(threadId);
                const written = yield* sql<{
                  message_id: string;
                }>`SELECT message_id FROM orchestration_v2_projection_messages WHERE thread_id=${threadId}`;
                const ids = new Set(written.map((row) => row.message_id));
                requireSafe(
                  ids.size === messages.length &&
                    messages.every((row) => ids.has(String(row.message_id))),
                );
              }
            }
          }),
        );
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
    return fresh;
  } finally {
    NodeFS.rmSync(tmp, { recursive: true, force: true });
  }
}
