import * as NodeFS from "node:fs";
import {
  IsoDateTime,
  ModelSelection,
  StoredProjectIcon,
  ProjectId,
  ProjectScript,
  ProjectTrackedFolders,
  ThreadEnvMode,
  ApplicationProjectEvent,
  ScheduledTask,
  ProviderInstanceId,
  RuntimeMode,
  ThreadId,
  ClaudeSettings,
  CodexSettings,
  AntigravitySettings,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as Result from "effect/Result";
import * as Issue from "effect/SchemaIssue";
import * as C from "./packages/contracts/src/orchestrationV2.ts";
import { builtInSecretProviderDefinitions } from "./packages/secret-provider-definitions/src/registry.ts";
import { CursorSettings } from "./packages/provider-cursor/src/settings.ts";
import { FxSettings } from "./packages/provider-fx/src/settings.ts";
import { PiSettings } from "./packages/provider-pi/src/settings.ts";
import { MuseSettings } from "./packages/provider-muse/src/settings.ts";
import { KiroSettings } from "./packages/provider-kiro/src/settings.ts";
import { OpenCodeSettings } from "./packages/provider-opencode/src/settings.ts";
import { AcpRegistrySettings } from "./packages/provider-acp-registry/src/settings.ts";
import {
  fromLenientJson,
  PersistedServerSettings,
  LegacyProviderSettingsJson,
  readInstanceBinaryPaths,
  readMcpServerSnippets,
} from "./stockSettings.ts";

const driverSchemas = new Map(
  Object.entries({
    codex: CodexSettings,
    claudeAgent: ClaudeSettings,
    antigravity: AntigravitySettings,
    cursor: CursorSettings,
    fx: FxSettings,
    pi: PiSettings,
    muse: MuseSettings,
    kiro: KiroSettings,
    opencode: OpenCodeSettings,
    acpRegistry: AcpRegistrySettings,
  }),
);
const tables = {
  threads: C.OrchestrationV2AppThreadJson,
  runs: C.OrchestrationV2RunJson,
  run_attempts: C.OrchestrationV2RunAttemptJson,
  nodes: C.OrchestrationV2ExecutionNodeJson,
  subagents: C.OrchestrationV2SubagentJson,
  provider_sessions: C.OrchestrationV2ProviderSessionJson,
  provider_threads: C.OrchestrationV2ProviderThreadJson,
  provider_turns: C.OrchestrationV2ProviderTurnJson,
  runtime_requests: C.OrchestrationV2RuntimeRequestJson,
  messages: C.OrchestrationV2ConversationMessageJson,
  plans: C.OrchestrationV2PlanArtifact,
  checkpoint_scopes: C.OrchestrationV2CheckpointScopeJson,
  checkpoints: C.OrchestrationV2CheckpointJson,
  context_handoffs: C.OrchestrationV2ContextHandoffJson,
  context_transfers: C.OrchestrationV2ContextTransferJson,
  turn_items: C.OrchestrationV2TurnItemJson,
};
// Stock ProjectStore.ProjectDbRow and its SELECT, also checked before migrations add two columns.
const ProjectDbRow = Schema.Struct({
  projectId: ProjectId,
  title: Schema.String,
  hasCustomTitle: Schema.BooleanFromBit,
  workspaceRoot: Schema.String,
  defaultModelSelection: Schema.NullOr(Schema.fromJsonString(ModelSelection)),
  defaultThreadEnvMode: Schema.NullOr(ThreadEnvMode),
  autoPull: Schema.BooleanFromBit,
  faviconPath: Schema.NullOr(Schema.String),
  projectIcon: Schema.NullOr(Schema.fromJsonString(StoredProjectIcon)),
  scripts: Schema.fromJsonString(Schema.Array(ProjectScript)),
  trackedFolders: Schema.fromJsonString(ProjectTrackedFolders),
  pinnedAt: Schema.NullOr(IsoDateTime),
  archivedAt: Schema.NullOr(IsoDateTime),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  deletedAt: Schema.NullOr(IsoDateTime),
});

class InvalidStockRow extends Error {}

// Dictionary keys and formatted messages may contain user data. Emit only named schema fields.
function fieldPath(schema, issue) {
  const [first] = Issue.makeFormatterStandardSchemaV1()(issue).issues;
  let path = "$";
  let candidates = [schema];
  for (const key of first?.path ?? []) {
    if (typeof key === "number") {
      candidates = candidates.flatMap((s) => (s.value ? [s.value] : []));
      path += "[]";
    } else {
      candidates = candidates.flatMap((s) =>
        (s.members ?? [s]).flatMap((member) =>
          member.fields && Object.hasOwn(member.fields, key) ? [member.fields[key]] : [],
        ),
      );
      if (!candidates.length) break;
      path += "." + key;
    }
  }
  return path;
}

export function checkStock(db, settingsPath, progress) {
  let table = "settings.json";
  let eventType = "";
  function invalid(path) {
    throw new InvalidStockRow([table, eventType, path].filter(Boolean).join(" "));
  }
  function decode(schema, reportSchema = schema) {
    const read = Schema.decodeUnknownResult(schema);
    return (value) => {
      const result = read(value);
      if (Result.isFailure(result)) invalid(fieldPath(reportSchema, result.failure.issue));
      return result.success;
    };
  }
  function json(value, field) {
    try {
      return JSON.parse(value);
    } catch {
      invalid(field);
    }
  }
  let skippedEvents = 0;
  function* scan(name, sql) {
    table = name;
    let rows = 0;
    const report = () => progress(table, rows, name === "orchestration_events" ? skippedEvents : 0);
    report();
    for (const row of db.prepare(sql).iterate()) {
      yield row;
      if (++rows % 25000 === 0) report();
    }
    if (rows % 25000 !== 0) report();
  }
  try {
    const raw = NodeFS.readFileSync(settingsPath, "utf8");
    const file = decode(fromLenientJson(Schema.Unknown))(raw);
    // Stock falls back to restrictive defaults on file errors, losing instance entries and the project-fold flag.
    const settings = decode(PersistedServerSettings)(
      readInstanceBinaryPaths(readMcpServerSnippets(file)),
    );
    decode(LegacyProviderSettingsJson.to)(file);
    function checkConfig(schema, config, path) {
      const result = Schema.decodeUnknownResult(schema)(config);
      if (Result.isFailure(result)) invalid(path + " " + fieldPath(schema, result.failure.issue));
    }
    for (const { driver, config } of Object.values(settings.providerInstances)) {
      const schema = driverSchemas.get(driver);
      if (schema) checkConfig(schema, config ?? {}, "$.providerInstances " + driver);
    }
    for (const { kind, config } of Object.values(settings.secretProviders)) {
      const definition = builtInSecretProviderDefinitions.find(kind);
      if (definition)
        checkConfig(definition.configSchema, config, "$.secretProviders " + definition.kind);
    }
    for (const [t, s] of Object.entries(tables)) {
      table = "orchestration_v2_projection_" + t;
      const info = db.prepare("pragma table_info(" + table + ")").all();
      const fields = Object.create(null);
      const knownFields = Object.create(null);
      for (const col of info) {
        if (col.name === "payload_json") continue;
        const key = col.pk
          ? "id"
          : col.name.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase());
        const candidates = [
          ...new Set((s.members ?? [s]).map((member) => member.fields?.[key]).filter(Boolean)),
        ];
        const isBit = ["streaming", "advances_app_run_count"].includes(col.name);
        const field = isBit
          ? Schema.BooleanFromBit
          : candidates.length === 1
            ? candidates[0]
            : candidates.length
              ? Schema.Union(candidates)
              : col.type === "INTEGER"
                ? Schema.Int
                : Schema.String;
        fields[col.name] = col.notnull || col.pk ? field : Schema.NullOr(field);
        if (isBit || (!col.pk && candidates.length && /^[a-z]+(?:_[a-z]+)*$/.test(col.name)))
          knownFields[col.name] = field;
      }

      const columns = decode(Schema.Struct(fields), Schema.Struct(knownFields));
      const payload = decode(s);
      for (const row of scan(table, "SELECT * FROM " + table)) {
        columns(row);
        payload(json(row.payload_json, "payload_json"));
      }
    }
    table = "projection_projects";
    const columns = new Set(
      db
        .prepare("PRAGMA table_info(projection_projects)")
        .all()
        .map((r) => r.name),
    );
    const migrated = db.prepare("SELECT max(migration_id) AS n FROM effect_sql_migrations").get().n;
    if (
      (migrated >= 87 && !columns.has("has_custom_title")) ||
      (migrated >= 104 && !columns.has("tracked_folders_json"))
    )
      throw Error("Missing migrated project columns");
    const projects = scan(
      table,
      `
      SELECT
        project_id AS "projectId",
        title,
        ${columns.has("has_custom_title") ? "has_custom_title" : "0"} AS "hasCustomTitle",
        workspace_root AS "workspaceRoot",
        default_model_selection_json AS "defaultModelSelection",
        default_thread_env_mode AS "defaultThreadEnvMode",
        auto_pull AS "autoPull",
        favicon_path AS "faviconPath",
        project_icon_json AS "projectIcon",
        scripts_json AS "scripts",
        ${columns.has("tracked_folders_json") ? "tracked_folders_json" : "'[]'"} AS "trackedFolders",
        pinned_at AS "pinnedAt",
        archived_at AS "archivedAt",
        created_at AS "createdAt",
        updated_at AS "updatedAt",
        deleted_at AS "deletedAt"
      FROM projection_projects
`,
    );

    const checkProject = decode(ProjectDbRow);
    for (const row of projects) checkProject(row);
    const project = decode(ApplicationProjectEvent);
    const threadEvents = new Map();
    for (const event of C.OrchestrationV2DomainEventJson.members) {
      const read = decode(
        Schema.Struct({
          sequence: C.OrchestrationV2StoredEvent.fields.sequence,
          commandId: C.OrchestrationV2StoredEvent.fields.commandId,
          event,
        }),
      );
      for (const type of event.fields.type.literals ?? [event.fields.type.literal])
        threadEvents.set(type, read);
    }
    for (const r of scan(
      "orchestration_events",
      `SELECT event_type,metadata_json,sequence,command_id,event_id,stream_id,occurred_at,
        causation_event_id,correlation_id,aggregate_kind,
        CASE WHEN event_type IN ('subagent.updated','turn-item.updated')
          AND json_valid(payload_json) AND json_type(payload_json,'$.promptSequence')='integer'
        THEN json_set(json_remove(payload_json,'$.promptSequence'),'$.prompt',
          (SELECT json_extract(anchor.payload_json,'$.prompt') FROM orchestration_events AS anchor
           WHERE anchor.sequence=json_extract(orchestration_events.payload_json,'$.promptSequence')))
        ELSE payload_json END AS payload_json
        FROM orchestration_events NOT INDEXED WHERE aggregate_kind='project'
    OR (aggregate_kind='thread' AND application_event_version=2) ORDER BY sequence`,
    )) {
      const isProject = r.aggregate_kind === "project";
      if (
        isProject
          ? !["project.created", "project.meta-updated", "project.deleted"].includes(r.event_type)
          : !threadEvents.has(r.event_type)
      ) {
        skippedEvents++;
        continue;
      }
      eventType = r.event_type;
      const metadata = json(r.metadata_json, "metadata_json");
      const payload = json(r.payload_json, "payload_json");
      const header = { sequence: r.sequence, commandId: r.command_id };
      if (isProject) {
        project({
          ...header,
          eventId: r.event_id,
          type: r.event_type,
          aggregateKind: "project",
          aggregateId: r.stream_id,
          occurredAt: r.occurred_at,
          causationEventId: r.causation_event_id,
          correlationId: r.correlation_id,
          metadata,
          payload,
        });
      } else {
        threadEvents.get(eventType)({
          ...header,
          event: {
            ...metadata,
            id: r.event_id,
            threadId: r.stream_id,
            type: r.event_type,
            occurredAt: r.occurred_at,
            payload,
          },
        });
      }
      eventType = "";
    }
    const runtime = decode(
      Schema.Struct({
        threadId: ThreadId,
        providerName: Schema.String,
        providerInstanceId: Schema.NullOr(ProviderInstanceId),
        adapterKey: Schema.String,
        runtimeMode: RuntimeMode,
        status: Schema.Literals(["starting", "running", "stopped", "error"]),
        lastSeenAt: IsoDateTime,
        resumeCursor: Schema.NullOr(Schema.fromJsonString(Schema.Unknown)),
        runtimePayload: Schema.NullOr(Schema.fromJsonString(Schema.Unknown)),
      }),
    );
    for (const row of scan(
      "provider_session_runtime",
      `SELECT thread_id threadId,provider_name providerName,provider_instance_id providerInstanceId,
    adapter_key adapterKey,runtime_mode runtimeMode,status,last_seen_at lastSeenAt,resume_cursor_json resumeCursor,
    runtime_payload_json runtimePayload FROM provider_session_runtime`,
    )) {
      runtime(row);
    }
    const task = decode(ScheduledTask);
    for (const r of scan("scheduled_tasks", "SELECT * FROM scheduled_tasks")) {
      const schedule = json(r.schedule_json, "schedule_json");
      task({
        id: r.task_id,
        title: r.title,
        prompt: r.prompt,
        enabled: r.enabled === 1,
        schedule,
        projectId: r.project_id,
        threadId: r.thread_id,
        threadMode: r.thread_mode,
        workspaceStrategy: json(r.workspace_strategy_json, "workspace_strategy_json"),
        modelSelection: json(r.model_selection_json, "model_selection_json"),
        runtimeMode: r.runtime_mode,
        interactionMode: r.interaction_mode,
        createdBy: r.created_by,
        creationSource: r.creation_source,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
        nextRunAt: r.next_run_at,
        lastRunAt: r.last_run_at,
        lastRunStatus: r.last_run_status,
        lastRunError: r.last_run_error,
        runCount: r.run_count,
        ...(schedule?.type === "webhook" && r.webhook_token !== null
          ? {
              webhook: {
                path: "/api/hooks/" + encodeURIComponent(r.task_id) + "/" + r.webhook_token,
                url: null,
                hasSecret: r.webhook_secret !== null,
              },
            }
          : {}),
      });
    }
  } catch (error) {
    return error instanceof InvalidStockRow
      ? error.message
      : [table, eventType, "$"].filter(Boolean).join(" ");
  }
  return null;
}
