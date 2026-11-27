// @effect-diagnostics nodeBuiltinImport:off - Synthetic offline fixture generation.
// @effect-diagnostics globalJsonInEffect:off - Synthetic persisted JSON fixture.
import type * as NodeSqlite from "node:sqlite";
import * as C from "@t3tools/contracts";
import * as Schema from "effect/Schema";

const decodeItem = Schema.decodeUnknownSync(C.OrchestrationV2TurnItemJson);
const decodeTask = Schema.decodeUnknownSync(C.ScheduledTask);

export function installRowRulesFixture(db: NodeSqlite.DatabaseSync) {
  const at = "2026-01-01T00:00:00.000Z";
  db.exec("BEGIN");
  for (const status of ["accepted", "rejected"])
    db.prepare(`INSERT INTO orchestration_command_receipts
      (command_id,aggregate_kind,aggregate_id,command_type,accepted_at,result_sequence,status,error)
      VALUES(?, 'thread','ordinary','thread.metadata.update',?,0,?,NULL)`).run(
      "synthetic-receipt-" + status,
      at,
      status,
    );
  for (const status of ["accepted", "rejected"])
    db.prepare(`INSERT INTO orchestration_v2_command_receipts
      (command_id,thread_id,command_type,accepted_at,result_sequence,status,error)
      VALUES(?,'ordinary','thread.metadata.update',?,0,?,NULL)`).run(
      "synthetic-retired-receipt-" + status,
      at,
      status,
    );
  for (const name of [
    "event-log-pruned-through",
    "event-log-prune-mark",
    "history-rewrite-fence",
    "legacy-plans-reasoning-imported",
    "legacy-tool-items-rederived",
    "legacy-activity-references",
    "pre-event-prune-generation",
    "pre-event-prune-copy",
  ])
    db.prepare(`INSERT INTO orchestration_v2_projection_metadata
    (projection_name,schema_version,last_sequence,updated_at) VALUES(?,1,0,?)`).run(name, at);
  const context = JSON.stringify({
    version: 1,
    records: [],
    issueContexts: [
      {
        id: "synthetic-issue",
        threadId: "ordinary",
        attachedAt: at,
        provider: "github",
        repository: "synthetic/repository",
        number: 1,
        title: "Synthetic issue",
        url: "https://example.invalid/issue/1",
        state: "open",
        author: null,
        body: "Synthetic body",
        comments: [],
      },
    ],
  });
  db.prepare(
    "UPDATE orchestration_v2_projection_messages SET payload_json=json_set(payload_json,'$.context',json(?))",
  ).run(context);
  db.prepare(
    "UPDATE orchestration_events SET payload_json=json_set(payload_json,'$.context',json(?)) WHERE event_type='message.updated'",
  ).run(context);
  const item = {
    id: "synthetic-context-item",
    threadId: "synthetic-finished",
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 9,
    type: "user_message",
    createdBy: "user",
    creationSource: "web",
    status: "completed",
    title: null,
    startedAt: at,
    completedAt: at,
    updatedAt: at,
    messageId: "synthetic-finished-message",
    inputIntent: "turn_start",
    text: "Synthetic context message",
    attachments: [],
    context: JSON.parse(context),
  };
  decodeItem(item);
  db.prepare(`INSERT INTO orchestration_v2_projection_turn_items
    (turn_item_id,thread_id,ordinal,type,status,updated_at,payload_json)
    VALUES('synthetic-context-item','synthetic-finished',9,'user_message','completed',?,?)`).run(
    at,
    JSON.stringify(item),
  );
  db.exec(
    "INSERT INTO orchestration_v2_turn_item_positions(thread_id,turn_item_id,ordinal) VALUES('synthetic-finished','synthetic-context-item',9)",
  );
  db.prepare(`INSERT INTO orchestration_events
    (event_id,aggregate_kind,stream_id,stream_version,event_type,occurred_at,actor_kind,payload_json,metadata_json,application_event_version)
    VALUES('synthetic-context-item-event','thread','synthetic-finished',4,'turn-item.updated',?,'server',?,'{}',2)`).run(
    at,
    JSON.stringify(item),
  );
  db.prepare(`INSERT INTO projection_projects
    (project_id,title,workspace_root,scripts_json,created_at,updated_at,deleted_at)
    VALUES('synthetic-baseline-project','Synthetic baseline','/synthetic/baseline','[]',?,?,?)`).run(
    at,
    at,
    at,
  );
  for (const type of ["project.created", "project.deleted"]) {
    const payload =
      type === "project.created"
        ? {
            projectId: "synthetic-baseline-project",
            title: "Synthetic baseline",
            workspaceRoot: "/synthetic/baseline",
            defaultModelSelection: null,
            scripts: [],
            createdAt: at,
            updatedAt: at,
          }
        : { projectId: "synthetic-baseline-project", deletedAt: at };
    db.prepare(`INSERT INTO orchestration_events
      (event_id,aggregate_kind,stream_id,stream_version,event_type,occurred_at,actor_kind,payload_json,metadata_json,application_event_version)
      VALUES(?, 'project','synthetic-baseline-project',?,?,?,'server',?,?,2)`).run(
      "synthetic-baseline-" + type,
      type === "project.created" ? 1 : 2,
      type,
      at,
      JSON.stringify(payload),
      '{ "applicationEventVersion" : 2, "migration" : 39 }',
    );
  }
  const row = db.prepare("SELECT * FROM scheduled_tasks LIMIT 1").get()!;
  const task: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    const name = (key.endsWith("_json") ? key.slice(0, -5) : key).replace(
      /_([a-z])/g,
      (_, letter: string) => letter.toUpperCase(),
    );
    task[name] = key.endsWith("_json") && typeof value === "string" ? JSON.parse(value) : value;
  }
  task.id = row.task_id;
  task.enabled = Boolean(row.enabled);
  const decodedTask = decodeTask(task);
  db.prepare(`INSERT INTO scheduled_task_webhook_pending
    (delivery_id,task_id,coalesce_key,due_at,state,task_json,request_json,delivery_ids_json)
    VALUES('synthetic-row-rules-delivery',?,'synthetic-row-rules-window',4070908800000,'dispatching',?,'{"method":"POST","path":"/synthetic","query":"","headers":{},"bodyText":""}','[]')`).run(
    decodedTask.id,
    JSON.stringify(decodedTask),
  );
  db.exec(
    "UPDATE orchestration_v2_projection_metadata SET last_sequence=(SELECT max(sequence) FROM orchestration_events) WHERE projection_name='thread-projections'; COMMIT",
  );
}
