// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics globalJsonInEffect:off
// A port of the reviewed converter kit (stock-cleanup.mjs). Keep every SQL statement byte-identical
// to the kit: its output was decoded, booted and compared against stock T3 Code v0.1.14.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeSqlite from "node:sqlite";
import * as NodePath from "node:path";

import { copyFileBytesPromise } from "../fileCopy.ts";
import { MoveToT3Refusal } from "./refusal.ts";

type Row = Record<string, NodeSqlite.SQLOutputValue>;

// ProjectScriptIcon in the stock v0.1.14 contract. Leave unrelated script validation to the decoder.
const stockIcons = new Set(["play", "test", "lint", "configure", "build", "debug"]);
export function normalizeScriptIcons(scripts: unknown): number[] {
  const indices: number[] = [];
  if (Array.isArray(scripts))
    scripts.forEach((script: unknown, index) => {
      if (
        script !== null &&
        typeof script === "object" &&
        Object.hasOwn(script, "icon") &&
        !stockIcons.has((script as { icon: string }).icon)
      ) {
        (script as { icon: string }).icon = "play";
        indices.push(index);
      }
    });
  return indices;
}

function rewriteProjectIcons(db: NodeSqlite.DatabaseSync, changes: string[]) {
  const titles = new Map<unknown, unknown>();
  let total = 0;
  function rewrite(rows: Row[], statement: string, event: boolean) {
    const update = db.prepare(statement);
    for (const row of rows) {
      const value = JSON.parse(String(row.data));
      if (!event) titles.set(row.id, row.title);
      const indices = normalizeScriptIcons(event ? value.scripts : value);
      for (const i of indices)
        update.run((event ? "$.scripts" : "$") + "[" + i + "].icon", row.key!);
      if (indices.length)
        changes.push(
          JSON.stringify(titles.get(row.id) ?? value.title ?? row.id) +
            " " +
            (event ? "event " + row.key : "project row") +
            ": " +
            indices.length +
            " script icons → play",
        );
      total += indices.length;
    }
  }
  rewrite(
    db
      .prepare(
        "SELECT project_id AS id, project_id AS key, title, scripts_json AS data FROM projection_projects",
      )
      .all(),
    "UPDATE projection_projects SET scripts_json=json_replace(scripts_json,?,'play') WHERE project_id=?",
    false,
  );
  rewrite(
    db
      .prepare(`SELECT sequence AS key, stream_id AS id, payload_json AS data FROM orchestration_events
    WHERE aggregate_kind='project' AND event_type IN ('project.created','project.meta-updated')`)
      .all(),
    "UPDATE orchestration_events SET payload_json=json_replace(payload_json,?,'play') WHERE sequence=?",
    true,
  );
  changes.push("Database script icons rewritten: " + total);
}

/** SHA-256 of the November rehearsal snapshot, the only database the interrupt override accepts. */
const REHEARSAL_SNAPSHOT_SHA256 =
  "ad945db05c66774d598462a1087ccc521f6d355f8889a6bb8a0a447ed8181262";

const present = (path: string) => NodeFS.lstatSync(path, { throwIfNoEntry: false }) !== undefined;

async function digest(path: string) {
  const hash = NodeCrypto.createHash("sha256");
  for await (const chunk of NodeFS.createReadStream(path, { highWaterMark: 4 * 1024 * 1024 }))
    hash.update(chunk as Buffer);
  return hash.digest("hex");
}

// Resolve existing ancestors as well as symlinks; the rest of the path need not exist yet.
function canonical(path: string): string {
  if (NodeFS.existsSync(path)) return NodeFS.realpathSync.native(path);
  const parent = NodePath.dirname(path);
  return parent === path ? path : NodePath.join(canonical(parent), NodePath.basename(path));
}

/** Whether `path` is `root` or inside it, after resolving links and ignoring case. */
export function isInside(root: string, path: string) {
  const rel = NodePath.relative(
    canonical(NodePath.resolve(root)).toLowerCase(),
    canonical(NodePath.resolve(path)).toLowerCase(),
  );
  return !NodePath.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + NodePath.sep);
}

export interface ConvertInput {
  /** A folded, stopped snapshot. Read only. */
  readonly source: string;
  /** A new file; must not exist. */
  readonly destination: string;
  /** Where the schedule inventory is created exclusively before schedules are paused. */
  readonly schedulesPath: string;
  /** Every styal home; neither file may be inside one. */
  readonly styalHomes: ReadonlyArray<string>;
  /** Interrupts the one live run in the digest-locked November rehearsal snapshot. */
  readonly rehearsal: boolean;
}

/**
 * Copies the snapshot to a new file and converts that file to the stock v0.1.14 shape in one
 * transaction. Refuses, leaving the copy unconverted and no inventory, if any work is in flight.
 */
export async function convertSnapshot(input: ConvertInput): Promise<ReadonlyArray<string>> {
  const { rehearsal } = input;
  const refuse = (reason: string, report: string = reason) =>
    new MoveToT3Refusal({ detail: reason, report: [report] });
  const file = canonical(NodePath.resolve(input.destination));
  const source = NodeFS.realpathSync.native(input.source);
  for (const path of [source, file])
    for (const root of input.styalHomes)
      if (isInside(root, path))
        throw refuse("Refusing to write the staging copy inside a styal home.");
  const dest = NodePath.resolve(input.destination);
  if (!NodeFS.statSync(source).isFile()) throw refuse("The snapshot is not a file.");
  if (
    present(source + "-journal") ||
    (present(source + "-wal") && NodeFS.statSync(source + "-wal").size)
  ) {
    throw refuse("The snapshot has a journal or non-empty WAL; it was not folded.");
  }
  const schedules = input.schedulesPath;
  const inventoryExists =
    "A schedule inventory already exists in this staging folder. Start a new attempt.";
  if (present(schedules)) throw refuse(inventoryExists);
  if (present(dest)) throw refuse("The staging database already exists. Start a new attempt.");
  if (["-wal", "-shm", "-journal"].some((suffix) => present(file + suffix)))
    throw refuse("A leftover SQLite sidecar is beside the staging database. Start a new attempt.");
  await copyFileBytesPromise(source, file, { flags: "wx" });
  NodeFS.chmodSync(file, 0o600);
  const hashes = await Promise.all([digest(source), digest(file)]);
  if (hashes[0] !== hashes[1])
    throw refuse("The staging copy does not match the snapshot. Start a new attempt.");
  const changes = ["Snapshot and staging copy SHA-256 match."];
  if (rehearsal && hashes[0] !== REHEARSAL_SNAPSHOT_SHA256)
    throw refuse(
      "The live-run override is restricted to the supplied November rehearsal snapshot.",
    );

  const db = new NodeSqlite.DatabaseSync(file);
  const p = "orchestration_v2_projection_";
  const active = "('pending','preparing','starting','running','waiting')";
  const live = "run_id IN (SELECT run_id FROM live_runs)";
  const sql = (query: string) => db.exec(query);
  const failures: string[] = [];
  const report: string[] = [];
  const affected = new Map<unknown, string>();
  function forbid(label: string, query: string, remedy: string) {
    const rows = db
      .prepare(`SELECT DISTINCT x.thread_id, coalesce(t.title, v.title, x.detail, '(no thread title)') AS title
      FROM (${query}) AS x LEFT JOIN ${p}threads t USING(thread_id)
      LEFT JOIN projection_threads v USING(thread_id) LIMIT 10`)
      .all();
    if (!rows.length) return;
    failures.push(label + ": " + remedy);
    const count = db
      .prepare(`SELECT count(*) AS n FROM (SELECT DISTINCT thread_id, detail FROM (${query}))`)
      .get()?.n;
    report.push(label + ": " + count + " threads or tasks. " + remedy);
    for (const row of rows) {
      if (affected.size === 10) break;
      affected.set(
        row.thread_id ?? row.title,
        (row.thread_id ?? "(no linked thread)") + " " + JSON.stringify(row.title),
      );
    }
  }
  function check(table: string, where: string, remedy: string, detail = "NULL", id = "thread_id") {
    forbid(
      table,
      "SELECT " + id + " AS thread_id, " + detail + " AS detail FROM " + table + " WHERE " + where,
      remedy,
    );
  }
  function stopOnFailures() {
    if (failures.length)
      throw new MoveToT3Refusal({
        detail:
          failures.join("\n") +
          "\nAffected threads or tasks (up to ten):\n" +
          [...affected.values()].join("\n") +
          "\nResolve these in styal, quit it again, then retry. Nothing outside the staging folder changed.",
        report,
      });
  }
  function change(label: string, query: string) {
    changes.push(label + ": " + db.prepare(query).run().changes + " rows");
  }
  const obsolete =
    "('thread-report.check','delegated-task.wake-timeout','message.mentioned-times.check')";
  let wroteSchedules = false;
  try {
    sql("PRAGMA busy_timeout=0; PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE");
    for (const [table, end] of [
      ["effect_sql_migrations", 86],
      ["yngatech_sql_migrations", 16],
    ] as const) {
      const ids = db.prepare("SELECT migration_id FROM " + table + " ORDER BY migration_id").all();
      if (ids.length !== end || ids.some((r, i) => r.migration_id !== i + 1))
        throw refuse(
          "Unexpected migration ledger " +
            table +
            "; moving requires complete ledgers 1–86 and 1–16. Update styal, start it once, quit it, then retry.",
        );
    }
    forbid(
      "Unimported V1 thread",
      `SELECT t.thread_id,t.title AS detail FROM projection_threads t LEFT JOIN orchestration_v2_legacy_imports i USING(thread_id)
      WHERE i.transcript_imported_at IS NULL`,
      "Complete the legacy transcript import.",
    );
    check(
      "orchestration_v2_legacy_imports",
      "transcript_imported_at IS NULL",
      "Complete or repair the legacy transcript import.",
    );
    check(
      "scheduled_tasks",
      "last_run_status='running'",
      "Finish the scheduled invocation and pause its schedule.",
      "title",
    );
    check(p + "messages", "streaming<>0", "Finish streaming or stop the turn.");
    check(
      p + "runtime_requests",
      "status='pending'",
      "Answer or cancel the outstanding approval or input request.",
    );
    check(
      p + "turn_items",
      "type='user_message' AND status='pending'",
      "Send, finish or withdraw the queued user message.",
    );
    check(
      p + "subagents",
      `status IN ${active} OR status IN ('queued','idle') OR completion_delivery_state IN ('pending','claimed')`,
      "Finish or cancel the child task and deliver its result.",
    );
    check(
      "orchestration_v2_effect_outbox",
      `status IN ('pending','running') AND effect_type NOT IN ${obsolete}`,
      "Allow the pending server action to finish.",
      "effect_type",
    );
    check(
      "orchestration_v2_thread_launch_workflows",
      "1",
      "Finish or cancel the thread launch.",
      "title",
    );
    for (const table of ["workflow_runs", "workflow_waits", "workflow_triggers"]) {
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) {
        const id = db
          .prepare("PRAGMA table_info(" + table + ")")
          .all()
          .some((c) => c.name === "thread_id")
          ? "thread_id"
          : "NULL";
        check(table, "1", "Resolve or remove outstanding workflows in styal.", "NULL", id);
      }
    }
    forbid(
      "Background command on a finished run",
      `SELECT item.thread_id, NULL AS detail FROM ${p}turn_items item
      JOIN ${p}runs run ON run.run_id=item.run_id AND run.thread_id=item.thread_id
      JOIN ${p}threads thread ON thread.thread_id=item.thread_id
      WHERE thread.deleted_at IS NULL AND item.type='command_execution' AND item.status='running'
        AND run.status IN ('completed','failed','cancelled','interrupted')`,
      "Stop the background task from the named thread in styal and confirm its process has exited.",
    );
    sql(`CREATE TEMP TABLE live_runs AS SELECT run_id FROM ${p}runs WHERE status IN ${active}`);
    if (!rehearsal)
      check(
        p + "runs",
        live,
        "Finish or interrupt the live run in styal, including the coordinating thread.",
      );
    for (const [table, owner] of [
      ["run_attempts", live],
      [
        "provider_turns",
        `run_attempt_id IN (SELECT attempt_id FROM ${p}run_attempts WHERE ${live})`,
      ],
    ])
      check(
        p + table,
        `status IN ${active} AND (${owner}) IS NOT TRUE`,
        "Stop the outstanding provider activity and confirm its thread is idle.",
      );
    stopOnFailures();
    const now = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
    function finish(table: string, owner: string, status: string, timestampColumn: boolean) {
      change(
        "Interrupt rehearsal " + table,
        `UPDATE ${p}${table} SET status='${status}', ${timestampColumn ? "completed_at=" + now + "," : ""}
        payload_json=json_set(payload_json,'$.status','${status}','$.completedAt',${now})
        WHERE status IN ${active} AND ${owner}`,
      );
    }
    let fd: number;
    try {
      fd = NodeFS.openSync(schedules, "wx", 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") throw refuse(inventoryExists);
      throw error;
    }
    wroteSchedules = true;
    try {
      const rows = db
        .prepare("SELECT task_id,title,enabled,next_run_at FROM scheduled_tasks ORDER BY task_id")
        .all();
      NodeFS.writeFileSync(fd, JSON.stringify(rows, null, 2) + "\n");
      changes.push("Schedule inventory: " + rows.length + " rows");
      NodeFS.fsyncSync(fd);
    } finally {
      NodeFS.closeSync(fd);
    }

    change(
      "Pause schedules",
      `UPDATE scheduled_tasks SET enabled=0,next_run_at=NULL WHERE enabled<>0 OR next_run_at IS NOT NULL`,
    );
    change(
      "Remove obsolete pending effects",
      `DELETE FROM orchestration_v2_effect_outbox WHERE status IN ('pending','running') AND effect_type IN ${obsolete}`,
    );
    if (rehearsal) {
      finish("nodes", live + " AND kind<>'todo_list'", "interrupted", true);
      finish(
        "turn_items",
        live + " AND type IN ('command_execution','dynamic_tool','subagent')",
        "cancelled",
        false,
      );
      finish(
        "provider_turns",
        `run_attempt_id IN (SELECT attempt_id FROM ${p}run_attempts WHERE ${live})`,
        "interrupted",
        true,
      );
      finish("run_attempts", live, "interrupted", false);
      finish("runs", live, "interrupted", true);
    }
    for (const row of db
      .prepare(`SELECT DISTINCT pt.thread_id,t.title FROM ${p}provider_threads pt
      LEFT JOIN ${p}threads t USING(thread_id) WHERE json_array_length(pt.payload_json,'$.pendingBackgroundTasks')>0`)
      .all())
      changes.push(
        "Cleared pending background tasks: " + row.thread_id + " " + JSON.stringify(row.title),
      );
    change(
      "Clear active provider threads and background tasks",
      `UPDATE ${p}provider_threads SET status=CASE WHEN status='active' THEN 'idle' ELSE status END,
      payload_json=json_set(payload_json,'$.status',CASE WHEN status='active' THEN 'idle' ELSE status END,
        '$.pendingBackgroundTasks',json('[]'))
      WHERE status='active' OR json_array_length(payload_json,'$.pendingBackgroundTasks')>0`,
    );
    change(
      "Stop provider sessions",
      `UPDATE ${p}provider_sessions SET status=CASE WHEN status='error' THEN 'error' ELSE 'stopped' END,
        payload_json=json_set(payload_json,'$.status',CASE WHEN status='error' THEN 'error' ELSE 'stopped' END,'$.extensionStatuses',json('[]'))
        WHERE status NOT IN ('stopped','error') OR (status='error' AND json_array_length(payload_json,'$.extensionStatuses')>0)`,
    );
    // styal records command ownership here; stock's historical task carries its command text.
    const commandObject = "json_type(task.value,'$.command')='object'";
    change(
      "Translate historical background command events",
      `UPDATE orchestration_events SET payload_json=json_replace(
      payload_json,'$.pendingBackgroundTasks',json((SELECT json_group_array(json(CASE
        WHEN ${commandObject} AND json_type(task.value,'$.command.input')='text'
          THEN json_replace(task.value,'$.command',task.value -> '$.command.input')
        WHEN ${commandObject} THEN json_remove(task.value,'$.command')
        ELSE task.value END) ORDER BY task.key)
        FROM json_each(payload_json,'$.pendingBackgroundTasks') task)))
      WHERE aggregate_kind='thread' AND application_event_version=2 AND event_type='provider-thread.updated'
        AND EXISTS(SELECT 1 FROM json_each(payload_json,'$.pendingBackgroundTasks') task WHERE ${commandObject})`,
    );
    change(
      "Translate historical permission events",
      `UPDATE orchestration_events SET payload_json=json_set(payload_json,'$.responseCapability',
      json_object('type','not_resumable','reason','Historical styal server request'))
      WHERE application_event_version=2 AND aggregate_kind='thread' AND event_type='runtime-request.updated'
        AND json_extract(payload_json,'$.responseCapability.type')='server'`,
    );
    change(
      "Translate historical permissions",
      `UPDATE ${p}runtime_requests SET payload_json=json_set(payload_json,'$.responseCapability',
        json_object('type','not_resumable','reason','Historical styal server request'))
        WHERE status IN ('cancelled','resolved','expired') AND json_extract(payload_json,'$.responseCapability.type')='server'`,
    );
    change(
      "End PR watches",
      `UPDATE ${p}threads SET payload_json=json_set(payload_json,'$.pullRequests',json((
        SELECT json_group_array(json(CASE WHEN json_type(value,'$.watch')='object'
          THEN json_set(json_remove(value,'$.watch'),'$.endedWatch',json_extract(value,'$.watch')) ELSE value END))
        FROM json_each(payload_json,'$.pullRequests'))))
        WHERE EXISTS(SELECT 1 FROM json_each(payload_json,'$.pullRequests') WHERE json_type(value,'$.watch')='object')`,
    );
    change(
      "Disable limit auto-resume",
      `UPDATE ${p}threads SET payload_json=json_set(payload_json,'$.limitRecovery.autoResume',json('false'))
        WHERE json_extract(payload_json,'$.limitRecovery.autoResume')=1`,
    );
    change(
      "Clear title regeneration and rollback requests",
      `UPDATE ${p}threads SET payload_json=json_remove(payload_json,'$.titleRegeneration','$.rollbackRequestId')
        WHERE json_extract(payload_json,'$.titleRegeneration') IS NOT NULL OR json_extract(payload_json,'$.rollbackRequestId') IS NOT NULL`,
    );
    for (const table of [
      "auth_sessions",
      "auth_pairing_links",
      "peer_environment_links",
      "scheduled_task_webhook_pending",
    ])
      change("Clear " + table, "DELETE FROM " + table);
    for (const table of [
      "styal_legacy_v1_thread_activities",
      "styal_legacy_v1_turns",
      "styal_legacy_v1_rederived_items",
      "styal_projection_legacy_turn_usage",
      "worktree_stripped",
      "workspace_port_allocations",
      "hardware_leases",
      "hardware_audit_events",
      "yngatech_sql_migrations",
    ]) {
      // styal creates this undo table only when a re-derive pass changes items, and drops it 30 days on.
      if (
        table === "styal_legacy_v1_rederived_items" &&
        !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)
      ) {
        changes.push("Drop " + table + ": absent");
        continue;
      }
      sql("DROP TABLE " + table);
      changes.push("Drop " + table + ": 1 table (DDL)");
    }
    for (const suffix of ["report_key_idx", "report_answer_idx"]) {
      sql("DROP INDEX " + p + "messages_" + suffix);
      changes.push("Drop " + suffix + ": 1 index (DDL)");
    }

    // Stock v0.1.14 ProjectionStore.getRecoveryThreadIds, without project filters or index hints.
    function recovery(kind: string, candidates: string) {
      const remedy = {
        "queued-runs": "Complete or cancel queued and held runs.",
        "unread-steers": "Deliver or withdraw the pending steer.",
        "delegated-completions": "Finish delivery of the delegated completion.",
        "subagent-results": "Deliver the missing child result to its parent.",
        "restart-continuations": "Finish the continuation and stop its provider session.",
        runtime: "Stop the thread and complete its pending provider work.",
      }[kind]!;
      forbid(
        kind,
        `SELECT thread_id, NULL AS detail FROM ${p}threads WHERE deleted_at IS NULL AND thread_id IN (${candidates})
        ${kind === "queued-runs" ? "AND archived_at IS NULL" : ""}`,
        remedy,
      );
    }
    recovery(
      "queued-runs",
      `SELECT thread_id FROM ${p}runs
      WHERE status = 'queued'
        AND NOT EXISTS (
          SELECT 1 FROM ${p}runs AS active
          WHERE active.thread_id = ${p}runs.thread_id
            AND active.status IN ('preparing', 'starting', 'running', 'waiting')
        )`,
    );
    recovery(
      "unread-steers",
      `SELECT item.thread_id FROM ${p}turn_items AS item
      JOIN ${p}runs AS run ON run.run_id = item.run_id
      WHERE item.type = 'user_message' AND item.status = 'pending'
        AND run.status IN ('completed', 'interrupted', 'failed', 'cancelled')
        AND CASE WHEN json_valid(item.payload_json)
          THEN json_extract(item.payload_json, '$.inputIntent') IN ('steer', 'promoted_queued_to_steer')
          ELSE 0 END`,
    );
    recovery(
      "delegated-completions",
      `SELECT thread_id FROM ${p}runs
      WHERE CASE WHEN json_valid(payload_json)
        THEN json_type(payload_json, '$.delegatedCompletion.delivery') = 'object'
        ELSE 0 END`,
    );
    recovery(
      "subagent-results",
      `SELECT child.thread_id FROM ${p}threads AS child
      WHERE CASE WHEN json_valid(child.payload_json) THEN
        json_extract(child.payload_json, '$.lineage.relationshipToParent') = 'subagent'
        AND json_extract(child.payload_json, '$.lineage.parentThreadId') IS NOT NULL
        AND json_extract(child.payload_json, '$.forkedFrom.type') = 'node'
        ELSE 0 END
        AND (EXISTS (
          SELECT 1 FROM ${p}runs AS requested
          JOIN ${p}subagents AS task
            ON task.subagent_id = json_extract(requested.payload_json, '$.delegatedTaskId')
          WHERE requested.thread_id = child.thread_id
            AND requested.status IN ('completed', 'interrupted', 'failed', 'cancelled', 'rolled_back')
            AND task.child_thread_id = child.thread_id
            AND json_extract(task.payload_json, '$.origin') = 'app_owned'
            AND json_extract(task.payload_json, '$.result') IS NULL
        ) OR (
          (SELECT status FROM ${p}runs
           WHERE thread_id = child.thread_id
             AND NOT (status = 'queued' AND json_extract(payload_json, '$.queueHeld') IS 1)
           ORDER BY ordinal DESC LIMIT 1
          ) IN ('completed', 'interrupted', 'failed', 'cancelled', 'rolled_back')
          AND NOT EXISTS (
          SELECT 1 FROM ${p}context_transfers
          WHERE source_thread_id = child.thread_id
            AND target_thread_id = json_extract(child.payload_json, '$.lineage.parentThreadId')
            AND type = 'subagent_result'
        )))`,
    );
    recovery(
      "restart-continuations",
      `SELECT thread_id FROM (
        SELECT bindings.thread_id
        FROM ${p}provider_sessions AS sessions
        JOIN ${p}provider_session_bindings AS bindings
          ON bindings.provider_session_id = sessions.provider_session_id
        WHERE sessions.status NOT IN ('stopped', 'error')
        UNION
        SELECT thread_id FROM ${p}provider_sessions AS sessions
        WHERE status NOT IN ('stopped', 'error') AND thread_id IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM ${p}provider_session_bindings AS bindings
            WHERE bindings.provider_session_id = sessions.provider_session_id
          )
      )
      WHERE thread_id IN (
        SELECT thread_id FROM ${p}provider_threads
        WHERE status = 'active'
          OR CASE WHEN json_valid(payload_json)
            THEN json_array_length(payload_json, '$.pendingBackgroundTasks') > 0
            ELSE 0 END
        UNION
        SELECT thread_id FROM ${p}turn_items
        WHERE type IN ('command_execution', 'dynamic_tool', 'subagent')
          AND status IN ('pending', 'running', 'waiting')
      )
      UNION
      SELECT thread_id FROM ${p}runs
      WHERE status = 'starting'
        AND CASE WHEN json_valid(payload_json)
          THEN json_extract(payload_json, '$.restartContinuationOfRunId') IS NOT NULL
          ELSE 0 END`,
    );
    recovery(
      "runtime",
      `WITH pending_provider_threads AS MATERIALIZED (
        SELECT provider_thread_id, thread_id, owner_node_id
        FROM ${p}provider_threads
        WHERE status = 'active'
          OR CASE WHEN json_valid(payload_json)
            THEN json_array_length(payload_json, '$.pendingBackgroundTasks') > 0
            ELSE 0 END
      )
      SELECT thread_id FROM ${p}runs
      WHERE status IN ('preparing', 'starting', 'running', 'waiting')
      UNION
      SELECT thread_id FROM ${p}runs
      WHERE status = 'queued'
        AND CASE WHEN json_valid(payload_json)
          THEN json_extract(payload_json, '$.queueHeld') IS NOT 1
          ELSE 1 END
      UNION
      SELECT thread_id FROM ${p}runtime_requests
      WHERE status = 'pending'
      UNION
      SELECT (
        SELECT bindings.thread_id
        FROM ${p}provider_session_bindings AS bindings
        JOIN ${p}threads AS threads
          ON threads.thread_id = bindings.thread_id
        WHERE bindings.provider_session_id = sessions.provider_session_id
          AND threads.deleted_at IS NULL
        ORDER BY bindings.thread_id LIMIT 1
      )
      FROM ${p}provider_sessions AS sessions
      WHERE sessions.status NOT IN ('stopped', 'error')
        OR (sessions.status = 'error' AND CASE WHEN json_valid(sessions.payload_json)
          THEN json_array_length(sessions.payload_json, '$.extensionStatuses') > 0
          ELSE 0 END)
      UNION
      SELECT sessions.thread_id
      FROM ${p}provider_sessions AS sessions
      WHERE sessions.status NOT IN ('stopped', 'error')
        AND sessions.thread_id IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM ${p}provider_session_bindings AS bindings
          WHERE bindings.provider_session_id = sessions.provider_session_id
        )
      UNION
      SELECT thread_id FROM pending_provider_threads
      UNION
      SELECT nodes.thread_id FROM pending_provider_threads
      CROSS JOIN ${p}nodes AS nodes
        ON nodes.node_id = pending_provider_threads.owner_node_id
      UNION
      SELECT subagents.thread_id FROM pending_provider_threads
      CROSS JOIN ${p}subagents AS subagents
        ON subagents.provider_thread_id = pending_provider_threads.provider_thread_id
      WHERE subagents.origin = 'provider_native'
      UNION
      SELECT subagents.child_thread_id FROM ${p}subagents AS subagents
      WHERE subagents.child_thread_id IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM ${p}nodes AS node
          WHERE node.thread_id = subagents.child_thread_id
            AND node.status IN ('pending', 'starting', 'running', 'waiting')
            AND node.run_id IS NULL
            AND node.kind = 'root_turn'
        )
      UNION
      SELECT thread_id FROM ${p}subagents
      WHERE origin = 'provider_native'
        AND status IN ('pending', 'running', 'waiting')
      UNION
      SELECT item.thread_id FROM ${p}turn_items AS item
      WHERE NOT EXISTS (
          SELECT 1 FROM ${p}runs AS run
          WHERE run.run_id = item.run_id AND run.status = 'rolled_back'
        )
        AND type IN ('command_execution', 'dynamic_tool', 'subagent')
        AND status IN ('pending', 'running', 'waiting')
      UNION
      SELECT thread_id FROM orchestration_v2_effect_outbox
      WHERE status IN ('pending', 'running')`,
    );
    stopOnFailures();
    rewriteProjectIcons(db, changes);
    sql("COMMIT");
    wroteSchedules = false;
    changes.push("Committed. All six stock recovery checks are empty.");
    return changes;
  } catch (error) {
    if (db.isTransaction) sql("ROLLBACK");
    if (wroteSchedules) NodeFS.unlinkSync(schedules);
    throw error;
  } finally {
    db.close();
  }
}
