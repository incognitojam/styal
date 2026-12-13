// @effect-diagnostics nodeBuiltinImport:off
import * as PhysicalFileSystem from "@t3tools/shared/PhysicalFileSystem";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  defaultInstanceIdForDriver,
  EventId,
  LegacyImportError,
  type LegacyImportProjectPreview,
  type LegacyImportRequest,
  type LegacyImportResult,
  NonNegativeInt,
  ProviderDriverKind,
  ProviderInstanceId,
  ProjectId,
  RuntimeMode,
  ThreadId,
  CommandId,
  IsoDateTime,
} from "@t3tools/contracts";
import {
  OrchestrationAggregateKind,
  OrchestrationEvent,
  OrchestrationEventType,
} from "@t3tools/contracts/legacy-orchestration";
import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { materializeV2ForkHistory } from "./V2ForkHistoryImport.ts";
import { makeV2HistoryWriter, readV2SourceProjection } from "./V2HistoryImport.ts";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts";
import { attachmentRelativePath } from "../attachmentStore.ts";
import { ServerConfig } from "../config.ts";
import { copyFileBytesPromise } from "../fileCopy.ts";
import {
  makeLegacyHistoryWriter,
  type HistoricalProviderContinuation,
} from "./LegacyHistoryWriter.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import {
  ProviderSessionManagerV2,
  type ProviderSessionManagerV2Error,
} from "../orchestration-v2/ProviderSessionManager.ts";
import { resolveAttachmentRelativePath } from "../attachmentPaths.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import {
  emptyLegacyImportDestinationState,
  inspectLegacyImportDestinationState,
  inspectOpenDatabase,
  legacyContinuationKey,
  legacySourceDatabasePath,
  openReadonlyDatabase,
  sanitizeLegacyResumeCursor,
  type LegacyImportDestinationState,
  type ReadonlyDatabase,
} from "./LegacyImportPreview.ts";
import { readLegacyImportPreferences } from "./LegacyImportPreferences.ts";
import {
  deriveLegacyTurnPromptLinks,
  prepareLegacyTurnPromptLinks,
  readLegacyTurnLifecycleEvents,
} from "./LegacyImportTurnPromptLinks.ts";

const SourceThreadRows = Schema.Array(Schema.Struct({ threadId: ThreadId }));
const SourceTableRows = Schema.Array(Schema.Struct({ name: Schema.String }));
const SourceEventRows = Schema.Array(
  Schema.Struct({
    sequence: NonNegativeInt,
    eventId: EventId,
    type: OrchestrationEventType,
    aggregateKind: OrchestrationAggregateKind,
    aggregateId: Schema.Union([ProjectId, ThreadId]),
    occurredAt: IsoDateTime,
    commandId: Schema.NullOr(CommandId),
    causationEventId: Schema.NullOr(EventId),
    correlationId: Schema.NullOr(CommandId),
    payloadJson: Schema.String,
    metadataJson: Schema.String,
  }),
);
const SourceRuntimeRows = Schema.Array(
  Schema.Struct({
    threadId: ThreadId,
    provider: ProviderDriverKind,
    providerInstanceId: Schema.NullOr(ProviderInstanceId),
    runtimeMode: RuntimeMode,
    lastSeenAt: IsoDateTime,
    resumeCursorJson: Schema.String,
  }),
);
const decodeSourceThreadRows = Schema.decodeUnknownSync(SourceThreadRows);
const decodeSourceTableRows = Schema.decodeUnknownSync(SourceTableRows);
const decodeSourceEventRows = Schema.decodeUnknownSync(SourceEventRows);
const decodeSourceRuntimeRows = Schema.decodeUnknownSync(SourceRuntimeRows);
const decodeUnknownJsonString = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const decodeOrchestrationEvent = Schema.decodeUnknownSync(OrchestrationEvent);
const decodeProjectId = Schema.decodeUnknownSync(ProjectId);
const isLegacyImportError = Schema.is(LegacyImportError);

interface LegacySourceProjectPlan {
  readonly projectId: ProjectId;
  readonly project: LegacyImportProjectPreview;
  readonly threadIds: ReadonlyArray<ThreadId>;
  readonly repairThreadIds: ReadonlyArray<ThreadId>;
  readonly repairEvents: ReadonlyMap<ThreadId, ReadonlyArray<OrchestrationEvent>>;
  readonly continuations: ReadonlyMap<ThreadId, HistoricalProviderContinuation>;
  readonly events: ReadonlyArray<OrchestrationEvent>;
  readonly v2Projections?: ReadonlyMap<ThreadId, OrchestrationV2ThreadProjection>;
  readonly v2MaterializedFallbacks?: ReadonlyMap<ThreadId, OrchestrationV2ThreadProjection>;
}

const OMITTED_EVENT_TYPES = new Set<OrchestrationEvent["type"]>([
  "thread.turn-start-requested",
  "thread.turn-interrupt-requested",
  "thread.approval-response-requested",
  "thread.user-input-response-requested",
  "thread.checkpoint-revert-requested",
  "thread.session-stop-requested",
  "thread.session-set",
]);
const OMITTED_ACTIVITY_KINDS = new Set([
  "approval.requested",
  "approval.resolved",
  "context-window.updated",
  "provider.approval.respond.failed",
  "user-input.requested",
  "user-input.resolved",
]);

function sourceFailure(reason: LegacyImportError["reason"], detail: string): LegacyImportError {
  return new LegacyImportError({ reason, detail });
}

function canonicalPath(path: string): string {
  try {
    return NodeFS.realpathSync.native(path);
  } catch {
    return NodePath.resolve(path);
  }
}

const eventColumns = `        SELECT
          events.sequence,
          events.event_id AS eventId,
          events.event_type AS type,
          events.aggregate_kind AS aggregateKind,
          events.stream_id AS aggregateId,
          events.occurred_at AS occurredAt,
          events.command_id AS commandId,
          events.causation_event_id AS causationEventId,
          events.correlation_id AS correlationId,
          events.payload_json AS payloadJson,
          events.metadata_json AS metadataJson
        FROM orchestration_events AS events
`;
function readProjectEvents(
  database: ReadonlyDatabase,
  projectId: ProjectId,
  threadIds: ReadonlyArray<ThreadId>,
): ReadonlyArray<OrchestrationEvent> {
  const threadFilter =
    threadIds.length === 0
      ? ""
      : `
          OR (
            events.aggregate_kind = 'thread'
            AND events.stream_id IN (${threadIds.map(() => "?").join(", ")})
          )
        `;
  const rows = decodeSourceEventRows(
    database.all(
      `
        ${eventColumns}
        WHERE
          (events.aggregate_kind = 'project' AND events.stream_id = ?)
          ${threadFilter}
        ORDER BY events.sequence ASC
      `,
      [projectId, ...threadIds],
    ),
  );

  return rows.map(decodeEventRow);
}

function decodeEventRow(row: (typeof SourceEventRows.Type)[number]) {
  return decodeOrchestrationEvent({
    sequence: row.sequence,
    eventId: row.eventId,
    type: row.type,
    aggregateKind: row.aggregateKind,
    aggregateId: row.aggregateId,
    occurredAt: row.occurredAt,
    commandId: row.commandId,
    causationEventId: row.causationEventId,
    correlationId: row.correlationId,
    payload: JSON.parse(row.payloadJson),
    metadata: JSON.parse(row.metadataJson),
  });
}

export function projectedProjectCreatedEvent(
  database: ReadonlyDatabase,
  projectId: ProjectId,
  historyOnly = false,
): OrchestrationEvent {
  const rows = database.all(
    historyOnly
      ? "SELECT title, workspace_root, created_at, updated_at FROM projection_projects WHERE project_id=?"
      : "SELECT * FROM projection_projects WHERE project_id = ?",
    [projectId],
  ) as ReadonlyArray<Record<string, unknown>>;
  const row = rows[0];
  if (row === undefined) {
    throw sourceFailure("unsupported-source", "The source project history is incomplete.");
  }
  const json = (column: string, fallback: unknown = null) =>
    typeof row[column] === "string" ? decodeUnknownJsonString(row[column]) : fallback;
  return decodeOrchestrationEvent({
    sequence: 0,
    eventId: `import:v2:project-created:${projectId}`,
    type: "project.created",
    aggregateKind: "project",
    aggregateId: projectId,
    occurredAt: row.created_at,
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    payload: {
      projectId,
      title: row.title,
      workspaceRoot: row.workspace_root,
      repositoryIdentity: json("repository_identity_json"),
      defaultModelSelection: json("default_model_selection_json"),
      faviconPath: row.favicon_path ?? null,
      additionalInstructions: row.additional_instructions ?? null,
      projectIcon: json("project_icon_json"),
      scripts: json("scripts_json", []),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    },
  });
}

function readSourceContinuations(
  database: ReadonlyDatabase,
  threadIds: ReadonlyArray<ThreadId>,
): ReadonlyMap<ThreadId, HistoricalProviderContinuation> {
  if (threadIds.length === 0) return new Map();
  const tables = new Set(
    decodeSourceTableRows(database.all("SELECT name FROM sqlite_master WHERE type = 'table'")).map(
      ({ name }) => name,
    ),
  );
  if (!tables.has("provider_session_runtime")) return new Map();
  const columns = new Set(
    decodeSourceTableRows(database.all("PRAGMA table_info(provider_session_runtime)")).map(
      ({ name }) => name,
    ),
  );
  const providerInstanceIdExpression = columns.has("provider_instance_id")
    ? "provider_instance_id"
    : "NULL";
  const runtimeModeExpression = columns.has("runtime_mode") ? "runtime_mode" : "'full-access'";
  const rows = decodeSourceRuntimeRows(
    database.all(
      `
        SELECT
          thread_id AS threadId,
          provider_name AS provider,
          ${providerInstanceIdExpression} AS providerInstanceId,
          ${runtimeModeExpression} AS runtimeMode,
          last_seen_at AS lastSeenAt,
          resume_cursor_json AS resumeCursorJson
        FROM provider_session_runtime
        WHERE
          resume_cursor_json IS NOT NULL
          AND thread_id IN (${threadIds.map(() => "?").join(", ")})
      `,
      threadIds,
    ),
  );
  return new Map(
    rows.flatMap((row) => {
      try {
        const resumeCursor = sanitizeLegacyResumeCursor(
          row.provider,
          decodeUnknownJsonString(row.resumeCursorJson),
        );
        if (resumeCursor === null) return [];
        return [
          [
            row.threadId,
            {
              threadId: row.threadId,
              provider: row.provider,
              providerInstanceId:
                row.providerInstanceId ?? defaultInstanceIdForDriver(row.provider),
              runtimeMode: row.runtimeMode,
              lastSeenAt: row.lastSeenAt,
              resumeCursor,
            },
          ] as const,
        ];
      } catch {
        return [];
      }
    }),
  );
}

function sanitizeHistoricalEvent(event: OrchestrationEvent): OrchestrationEvent | null {
  if (OMITTED_EVENT_TYPES.has(event.type)) {
    return null;
  }
  if (
    event.type === "thread.activity-appended" &&
    OMITTED_ACTIVITY_KINDS.has(event.payload.activity.kind)
  ) {
    return null;
  }
  if (event.type === "thread.meta-updated") {
    const {
      regenerateTitle: _regenerateTitle,
      previousTitle: _previousTitle,
      titleRegeneration: _titleRegeneration,
      ...payload
    } = event.payload;
    return { ...event, payload };
  }
  return event;
}

function mergeMessageEvents(
  previous: Extract<OrchestrationEvent, { readonly type: "thread.message-sent" }> | undefined,
  current: Extract<OrchestrationEvent, { readonly type: "thread.message-sent" }>,
): Extract<OrchestrationEvent, { readonly type: "thread.message-sent" }> {
  if (previous === undefined) {
    return { ...current, payload: { ...current.payload, streaming: false } };
  }

  const text = current.payload.streaming
    ? `${previous.payload.text}${current.payload.text}`
    : current.payload.text.length === 0
      ? previous.payload.text
      : current.payload.text;
  const attachments = current.payload.attachments ?? previous.payload.attachments;
  return {
    ...current,
    payload: {
      ...current.payload,
      text,
      streaming: false,
      createdAt: previous.payload.createdAt,
      ...(attachments === undefined ? {} : { attachments }),
    },
  };
}

function readLegacyEventsFrom(events: Iterable<OrchestrationEvent>) {
  const lifecycle: OrchestrationEvent[] = [];
  const retained = new Map<number, OrchestrationEvent>();
  const latest = new Map<string, number>();
  for (const raw of events) {
    if (raw.type === "thread.session-set" || raw.type === "thread.turn-start-requested")
      lifecycle.push(raw);
    let event = sanitizeHistoricalEvent(raw);
    if (!event) continue;
    if (event.type === "thread.message-sent" || event.type === "thread.activity-appended") {
      const key =
        event.type === "thread.message-sent"
          ? "m:" + event.payload.messageId
          : "a:" + event.payload.activity.id;
      const sequence = latest.get(key);
      const previous = sequence === undefined ? undefined : retained.get(sequence);
      if (sequence !== undefined) retained.delete(sequence);
      if (event.type === "thread.message-sent")
        event = mergeMessageEvents(
          previous?.type === "thread.message-sent" ? previous : undefined,
          event,
        );
      latest.set(key, event.sequence);
    }
    retained.set(event.sequence, event);
  }
  return prepareLegacyTurnPromptLinks(lifecycle, [...retained.values()]);
}

function readLegacyEvents(
  database: ReadonlyDatabase,
  projectId: ProjectId,
  threadIds: ReadonlyArray<ThreadId>,
) {
  return readLegacyEventsFrom(readProjectEvents(database, projectId, threadIds));
}

export function readLegacyThreadEvents(
  database: ReadonlyDatabase & { iterate: (sql: string, id: string) => Iterable<unknown> },
  projectId: ProjectId,
  threadId: ThreadId,
  targetProjectId: ProjectId,
) {
  const stream = database.iterate(
    `${eventColumns} WHERE events.aggregate_kind='thread' AND events.stream_id=? ORDER BY events.sequence`,
    threadId,
  );
  function* decoded() {
    for (const row of stream) yield decodeEventRow(decodeSourceEventRows([row])[0]!);
  }
  const events = readLegacyEventsFrom(decoded());
  if (
    !events.some(
      (e) =>
        e.type === "thread.created" &&
        e.payload.threadId === threadId &&
        e.payload.projectId === projectId,
    )
  )
    throw sourceFailure("unsupported-source", "Incomplete legacy thread.");
  const continuation = readSourceContinuations(database, [threadId]).get(threadId);
  return {
    continuation,
    events: prepareThreadEvents({
      plan: { events },
      targetProjectId,
      threadId,
      includeProject: false,
      unavailableAttachmentPaths: new Set(),
    }),
  };
}

function inspectSelectedProjects(
  database: ReadonlyDatabase,
  selectedProjectIds: ReadonlySet<string>,
  destination: LegacyImportDestinationState,
): ReadonlyArray<LegacySourceProjectPlan> {
  const preview = inspectOpenDatabase(database);
  if (preview.status !== "available") {
    const reason =
      preview.status === "not-found" || preview.reason === "current-database"
        ? "source-changed"
        : preview.reason === "unsupported-database"
          ? "unsupported-source"
          : "read-failed";
    throw sourceFailure(reason, "The T3 Code data is no longer available to import.");
  }

  const selectedProjects = preview.projects.filter((project) =>
    selectedProjectIds.has(project.projectId),
  );
  if (selectedProjects.length !== selectedProjectIds.size) {
    throw sourceFailure(
      "source-changed",
      "The available projects changed. Rescan before importing.",
    );
  }

  const v2Tables = database.all(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'orchestration_v2_projection_threads'",
  ) as ReadonlyArray<unknown>;
  if (v2Tables.length > 0) {
    database.exec("BEGIN");
    try {
      const selectedSourceThreads = decodeSourceThreadRows(
        database.all(
          `SELECT thread_id AS threadId FROM orchestration_v2_projection_threads WHERE json_extract(payload_json, '$.projectId') IN (${selectedProjects.map(() => "?").join(",") || "NULL"}) AND json_extract(payload_json, '$.deletedAt') IS NULL`,
          selectedProjects.map((project) => project.projectId),
        ),
      );
      const availableThreadIds = new Set([
        ...destination.threadIds,
        ...selectedSourceThreads.map((row) => row.threadId),
      ]);
      const plans = selectedProjects.map((project) => {
        const projectId = decodeProjectId(project.projectId);
        const allThreadIds = decodeSourceThreadRows(
          database.all(
            "SELECT thread_id AS threadId FROM orchestration_v2_projection_threads WHERE json_extract(payload_json, '$.projectId') = ? AND json_extract(payload_json, '$.deletedAt') IS NULL ORDER BY thread_id",
            [projectId],
          ),
        ).map((row) => row.threadId);
        const threadIds = allThreadIds.filter((id) => !destination.threadIds.has(id));
        const v2Projections = new Map(
          allThreadIds.map((id) => [
            id,
            materializeV2ForkHistory(
              readV2SourceProjection(database, id),
              availableThreadIds,
              (ancestor) => readV2SourceProjection(database, ancestor),
            ),
          ]),
        );
        const v2MaterializedFallbacks = new Map(
          [...v2Projections]
            .filter(
              ([, projection]) =>
                projection.thread.forkedFrom?.type === "run" &&
                !projection.thread.forkHistoryMaterialized,
            )
            .map(([id, projection]) => [
              id,
              materializeV2ForkHistory(projection, destination.threadIds, (ancestor) =>
                readV2SourceProjection(database, ancestor),
              ),
            ]),
        );
        const continuations = new Map<ThreadId, HistoricalProviderContinuation>();
        for (const [id, projection] of v2Projections) {
          const provider = projection.providerThreads.find(
            (row) => row.id === projection.thread.activeProviderThreadId,
          );
          if (
            provider?.nativeThreadRef?.nativeId === undefined ||
            provider.nativeThreadRef.nativeId === null
          )
            continue;
          const nativeId = provider.nativeThreadRef.nativeId;
          const resumeCursor =
            provider.driver === "codex"
              ? { threadId: nativeId }
              : provider.driver === "claudeAgent"
                ? {
                    resume: nativeId,
                    ...(provider.nativeConversationHeadRef?.nativeId == null
                      ? {}
                      : { resumeSessionAt: provider.nativeConversationHeadRef.nativeId }),
                  }
                : { sessionId: nativeId };
          continuations.set(id, {
            threadId: id,
            provider: provider.driver,
            providerInstanceId: provider.providerInstanceId,
            runtimeMode: projection.thread.runtimeMode,
            lastSeenAt: IsoDateTime.make(DateTime.formatIso(projection.thread.updatedAt)),
            resumeCursor,
          });
        }
        const repairThreadIds = allThreadIds.filter(
          (id) =>
            destination.threadIds.has(id) &&
            continuations.has(id) &&
            destination.continuationKeys.get(id) !==
              legacyContinuationKey({
                providerName: continuations.get(id)!.provider,
                providerInstanceId: continuations.get(id)!.providerInstanceId,
                resumeCursor: continuations.get(id)!.resumeCursor,
              }),
        );
        const projectEvents = readProjectEvents(database, projectId, []).filter(
          (event) => event.aggregateKind === "project",
        );
        // V2 pruning can remove project creation; thread history comes from projections.
        const events = projectEvents.some((event) => event.type === "project.created")
          ? projectEvents
          : [projectedProjectCreatedEvent(database, projectId), ...projectEvents];
        return {
          projectId,
          project,
          threadIds,
          repairThreadIds,
          repairEvents: new Map(),
          continuations,
          events,
          v2Projections,
          v2MaterializedFallbacks,
        } satisfies LegacySourceProjectPlan;
      });
      database.exec("COMMIT");
      return plans;
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
  }
  const tableRows = database.all(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'orchestration_events'",
  ) as ReadonlyArray<unknown>;
  if (tableRows.length === 0) {
    throw sourceFailure(
      "unsupported-source",
      "This T3 Code installation does not contain importable thread history.",
    );
  }

  database.exec("BEGIN");
  try {
    const projects = selectedProjects.map((project) => {
      const projectId = decodeProjectId(project.projectId);
      const allThreadIds = decodeSourceThreadRows(
        database.all(
          `
            SELECT thread_id AS threadId
            FROM projection_threads
            WHERE project_id = ? AND deleted_at IS NULL
            ORDER BY thread_id ASC
          `,
          [projectId],
        ),
      ).map(({ threadId }) => threadId);
      const continuations = readSourceContinuations(database, allThreadIds);
      const threadIds = allThreadIds.filter((threadId) => !destination.threadIds.has(threadId));
      const existingThreadIds = allThreadIds.filter((threadId) =>
        destination.threadIds.has(threadId),
      );
      const missingPromptLinks = deriveLegacyTurnPromptLinks(
        readLegacyTurnLifecycleEvents(database, existingThreadIds),
      ).filter(
        (event) =>
          destination.turnIdsByThreadId.get(event.payload.threadId)?.has(event.payload.turnId) ===
            true && !destination.turnPromptLinkEventIds.has(event.eventId),
      );
      const repairEvents = new Map<ThreadId, ReadonlyArray<OrchestrationEvent>>();
      for (const event of missingPromptLinks) {
        const threadId = event.payload.threadId;
        repairEvents.set(threadId, [...(repairEvents.get(threadId) ?? []), event]);
      }
      const repairThreadIds = existingThreadIds.filter((threadId) => {
        const continuation = continuations.get(threadId);
        return (
          repairEvents.has(threadId) ||
          (continuation !== undefined &&
            destination.continuationKeys.get(threadId) !==
              legacyContinuationKey({
                providerName: continuation.provider,
                providerInstanceId: continuation.providerInstanceId,
                resumeCursor: continuation.resumeCursor,
              }))
        );
      });
      const events = readLegacyEvents(database, projectId, threadIds);
      if (!events.some((event) => event.type === "project.created")) {
        throw sourceFailure(
          "unsupported-source",
          `The history for ${project.title} is incomplete and cannot be imported.`,
        );
      }
      if (
        threadIds.some(
          (threadId) =>
            !events.some(
              (event) => event.type === "thread.created" && event.payload.threadId === threadId,
            ),
        )
      ) {
        throw sourceFailure(
          "unsupported-source",
          `The thread history for ${project.title} is incomplete and cannot be imported.`,
        );
      }
      return {
        projectId,
        project,
        threadIds,
        repairThreadIds,
        repairEvents,
        continuations,
        events,
      } satisfies LegacySourceProjectPlan;
    });
    database.exec("COMMIT");
    return projects;
  } catch (error) {
    try {
      database.exec("ROLLBACK");
    } catch {
      // Closing the read-only connection releases the snapshot if rollback fails.
    }
    throw error;
  }
}

export const readLegacySourceSnapshot = Effect.fn("LegacyImport.readLegacySourceSnapshot")(
  function* ({
    sourceDatabasePath,
    currentDatabasePath,
    projectIds,
    destination = emptyLegacyImportDestinationState(),
  }: {
    readonly sourceDatabasePath: string;
    readonly currentDatabasePath: string;
    readonly projectIds: ReadonlyArray<string>;
    readonly destination?: LegacyImportDestinationState;
  }): Effect.fn.Return<ReadonlyArray<LegacySourceProjectPlan>, LegacyImportError, never> {
    if (!NodeFS.existsSync(sourceDatabasePath)) {
      return yield* sourceFailure("source-not-found", "No T3 Code data was found on this server.");
    }
    if (canonicalPath(sourceDatabasePath) === canonicalPath(currentDatabasePath)) {
      return yield* sourceFailure(
        "source-changed",
        "The detected T3 Code data is already this environment's live database.",
      );
    }

    return yield* Effect.acquireUseRelease(
      openReadonlyDatabase(sourceDatabasePath),
      (database) =>
        Effect.try({
          try: () => inspectSelectedProjects(database, new Set(projectIds), destination),
          catch: (error) =>
            isLegacyImportError(error)
              ? error
              : sourceFailure("read-failed", "The T3 Code data could not be read."),
        }),
      (database) => Effect.sync(() => database.close()).pipe(Effect.ignore),
    ).pipe(
      Effect.catchDefect(() =>
        Effect.fail(sourceFailure("read-failed", "The T3 Code data could not be read.")),
      ),
    );
  },
);

function withoutSequence(event: OrchestrationEvent): Omit<OrchestrationEvent, "sequence"> {
  const { sequence: _sequence, ...eventBase } = event;
  return eventBase;
}

function prepareThreadEvents(input: {
  readonly plan: Pick<LegacySourceProjectPlan, "events">;
  readonly targetProjectId: ProjectId;
  readonly threadId: ThreadId;
  readonly includeProject: boolean;
  readonly unavailableAttachmentPaths: ReadonlySet<string>;
}): ReadonlyArray<Omit<OrchestrationEvent, "sequence">> {
  return input.plan.events
    .filter((event) => {
      if (event.aggregateKind === "project") return input.includeProject;
      return event.aggregateId === input.threadId;
    })
    .map((event) => {
      if (event.type === "thread.message-sent" && event.payload.attachments !== undefined) {
        const attachments = event.payload.attachments.filter((attachment) => {
          const relativePath = attachmentRelativePath(attachment);
          return relativePath === null || !input.unavailableAttachmentPaths.has(relativePath);
        });
        if (attachments.length !== event.payload.attachments.length) {
          return withoutSequence({
            ...event,
            payload: { ...event.payload, attachments },
          });
        }
      }
      if (event.type !== "thread.created" || event.payload.projectId === input.targetProjectId) {
        return withoutSequence(event);
      }
      return withoutSequence({
        ...event,
        payload: { ...event.payload, projectId: input.targetProjectId },
      });
    });
}

function prepareProjectEvents(
  plan: LegacySourceProjectPlan,
): ReadonlyArray<Omit<OrchestrationEvent, "sequence">> {
  return plan.events.filter((event) => event.aggregateKind === "project").map(withoutSequence);
}

const copyThreadAttachments = Effect.fn("LegacyImport.copyThreadAttachments")(function* (input: {
  readonly events: ReadonlyArray<OrchestrationEvent>;
  readonly threadId: ThreadId;
  readonly sourceAttachmentsDir: string;
  readonly v2Projection?: OrchestrationV2ThreadProjection;
  readonly targetAttachmentsDir: string;
}): Effect.fn.Return<
  ReadonlySet<string>,
  LegacyImportError,
  PhysicalFileSystem.PhysicalFileSystem
> {
  const physicalFileSystem = yield* PhysicalFileSystem.PhysicalFileSystem;
  const relativePaths = new Set<string>();
  for (const event of input.events) {
    if (event.type !== "thread.message-sent" || event.payload.threadId !== input.threadId) {
      continue;
    }
    for (const attachment of event.payload.attachments ?? []) {
      const relativePath = attachmentRelativePath(attachment);
      if (relativePath !== null) relativePaths.add(relativePath);
    }
  }
  for (const message of input.v2Projection?.messages ?? []) {
    for (const attachment of message.attachments) {
      const relativePath = attachmentRelativePath(attachment);
      if (relativePath !== null) relativePaths.add(relativePath);
    }
  }
  if (relativePaths.size === 0) return new Set<string>();

  const stagingDirectory = NodePath.join(
    input.targetAttachmentsDir,
    ".legacy-import",
    NodeCrypto.randomUUID(),
  );
  return yield* Effect.tryPromise({
    try: async () => {
      await NodeFS.promises.mkdir(stagingDirectory, { recursive: true });
      const pendingMoves: Array<{ readonly stagedPath: string; readonly targetPath: string }> = [];
      const unavailableRelativePaths = new Set<string>();

      for (const relativePath of relativePaths) {
        const sourcePath = resolveAttachmentRelativePath({
          attachmentsDir: input.sourceAttachmentsDir,
          relativePath,
        });
        const targetPath = resolveAttachmentRelativePath({
          attachmentsDir: input.targetAttachmentsDir,
          relativePath,
        });
        const stagedPath = resolveAttachmentRelativePath({
          attachmentsDir: stagingDirectory,
          relativePath,
        });
        if (sourcePath === null || targetPath === null || stagedPath === null) {
          throw sourceFailure("read-failed", "A thread attachment has an invalid path.");
        }

        try {
          const targetStat = await NodeFS.promises.stat(targetPath);
          if (!targetStat.isFile()) {
            throw sourceFailure("read-failed", "A thread attachment could not be imported.");
          }
          continue;
        } catch (error) {
          if (isLegacyImportError(error)) throw error;
        }

        let sourceStat: NodeFS.Stats;
        try {
          sourceStat = await NodeFS.promises.stat(sourcePath);
        } catch (error) {
          if (
            typeof error === "object" &&
            error !== null &&
            "code" in error &&
            error.code === "ENOENT"
          ) {
            unavailableRelativePaths.add(relativePath);
            continue;
          }
          throw error;
        }
        if (!sourceStat.isFile()) {
          unavailableRelativePaths.add(relativePath);
          continue;
        }

        await copyFileBytesPromise(sourcePath, stagedPath, { flags: "wx" });
        const stagedStat = await NodeFS.promises.stat(stagedPath);
        if (!stagedStat.isFile() || stagedStat.size !== sourceStat.size) {
          throw sourceFailure("read-failed", "A thread attachment could not be copied safely.");
        }
        pendingMoves.push({ stagedPath, targetPath });
      }

      await NodeFS.promises.mkdir(input.targetAttachmentsDir, { recursive: true });
      for (const move of pendingMoves) {
        try {
          await NodeFS.promises.rename(move.stagedPath, move.targetPath);
        } catch {
          try {
            const targetStat = await NodeFS.promises.stat(move.targetPath);
            if (targetStat.isFile()) continue;
          } catch {
            // The original rename failure is reported below.
          }
          throw sourceFailure("read-failed", "A thread attachment could not be imported.");
        }
      }

      return unavailableRelativePaths;
    },
    catch: (error) =>
      isLegacyImportError(error)
        ? error
        : sourceFailure("read-failed", "A thread attachment could not be imported."),
  }).pipe(
    Effect.ensuring(
      Effect.promise(() =>
        physicalFileSystem.rm(stagingDirectory, { recursive: true, force: true }),
      ).pipe(Effect.ignore),
    ),
  );
});

const readDestinationState = Effect.fn("LegacyImport.readDestinationState")(function* (
  currentDatabasePath: string,
): Effect.fn.Return<LegacyImportDestinationState, LegacyImportError> {
  if (!NodeFS.existsSync(currentDatabasePath)) return emptyLegacyImportDestinationState();
  return yield* Effect.acquireUseRelease(
    openReadonlyDatabase(currentDatabasePath),
    (database) =>
      Effect.try({
        try: () => inspectLegacyImportDestinationState(database),
        catch: () => sourceFailure("read-failed", "The destination environment could not be read."),
      }),
    (database) => Effect.sync(() => database.close()).pipe(Effect.ignore),
  ).pipe(
    Effect.mapError(() =>
      sourceFailure("read-failed", "The destination environment could not be read."),
    ),
    Effect.catchDefect(() =>
      Effect.fail(sourceFailure("read-failed", "The destination environment could not be read.")),
    ),
  );
});

export class LegacyImportService extends Context.Service<
  LegacyImportService,
  {
    readonly importData: (
      request: LegacyImportRequest,
    ) => Effect.Effect<LegacyImportResult, LegacyImportError>;
  }
>()("@styal/cli/dataImport/LegacyImport/LegacyImportService") {}

export const makeLegacyImportService = Effect.fn("LegacyImport.makeLegacyImportService")(
  function* ({
    sourceStateDir,
    loadDestinationState,
    stopActiveProviderSession,
  }: {
    readonly sourceStateDir: string;
    readonly loadDestinationState?: () => Effect.Effect<
      LegacyImportDestinationState,
      LegacyImportError
    >;
    readonly stopActiveProviderSession: (
      threadId: ThreadId,
    ) => Effect.Effect<void, ProviderSessionManagerV2Error>;
  }) {
    const physical = yield* PhysicalFileSystem.PhysicalFileSystem;
    const config = yield* ServerConfig;
    const projects = yield* ProjectService;
    const serverSettings = yield* ServerSettingsService;
    const importHistoricalEvents = yield* makeLegacyHistoryWriter;
    const importV2History = yield* makeV2HistoryWriter;
    const sourceDatabasePath = legacySourceDatabasePath(sourceStateDir);
    const sourceSettingsPath = NodePath.join(sourceStateDir, "settings.json");
    const sourceAttachmentsDir = NodePath.join(sourceStateDir, "attachments");
    const loadCurrentDestinationState =
      loadDestinationState ?? (() => readDestinationState(config.dbPath));

    const importData = Effect.fn("LegacyImport.importData")(function* (
      request: LegacyImportRequest,
    ) {
      if (importHistoricalEvents === undefined) {
        return yield* sourceFailure(
          "read-failed",
          "This environment does not support importing T3 Code history.",
        );
      }

      const destination = yield* loadCurrentDestinationState();
      const sourceProjects = yield* readLegacySourceSnapshot({
        sourceDatabasePath,
        currentDatabasePath: config.dbPath,
        projectIds: request.projectIds,
        destination,
      });
      const importedProjectIds = new Set(destination.projectIds);
      const importedThreadIds = new Set(destination.threadIds);
      const projectResults: LegacyImportResult["projects"][number][] = [];

      for (const plan of sourceProjects) {
        const sourceProjectId = plan.projectId;
        const sameIdProject = yield* projects
          .getById(sourceProjectId)
          .pipe(
            Effect.mapError(() =>
              sourceFailure("read-failed", "The destination environment could not be read."),
            ),
          );
        const workspaceProject = Option.isSome(sameIdProject)
          ? Option.none()
          : yield* projects
              .getByWorkspaceRoot(plan.project.workspaceRoot)
              .pipe(
                Effect.mapError(() =>
                  sourceFailure("read-failed", "The destination environment could not be read."),
                ),
              );
        const activeProject = Option.orElse(sameIdProject, () => workspaceProject);
        const targetProjectId = Option.match(activeProject, {
          onNone: () => sourceProjectId,
          onSome: (project) => project.id,
        });
        const wasNewProject =
          Option.isNone(activeProject) && !importedProjectIds.has(sourceProjectId);
        let includeProject = wasNewProject;
        let importedThreadCount = 0;
        let repairedThreadCount = 0;
        let failedThreadCount = 0;
        let skippedAttachmentCount = 0;

        if (
          Option.isNone(activeProject) &&
          importedProjectIds.has(sourceProjectId) &&
          plan.threadIds.some((threadId) => !importedThreadIds.has(threadId))
        ) {
          projectResults.push({
            sourceProjectId,
            targetProjectId,
            title: plan.project.title,
            status: "failed",
            threadCount: 0,
            repairedThreadCount: 0,
            skippedAttachmentCount: 0,
            detail: "The matching project is no longer active on this server.",
          });
          continue;
        }

        if (plan.threadIds.length === 0 && includeProject) {
          const outcome = yield* Effect.exit(importHistoricalEvents(prepareProjectEvents(plan)));
          if (outcome._tag === "Failure") {
            yield* Effect.logWarning("Could not import an empty legacy T3 project", {
              projectId: sourceProjectId,
              cause: outcome.cause,
            });
            projectResults.push({
              sourceProjectId,
              targetProjectId,
              title: plan.project.title,
              status: "failed",
              threadCount: 0,
              repairedThreadCount: 0,
              skippedAttachmentCount: 0,
              detail: "The project could not be imported.",
            });
          } else {
            importedProjectIds.add(sourceProjectId);
            projectResults.push({
              sourceProjectId,
              targetProjectId,
              title: plan.project.title,
              status: "imported",
              threadCount: 0,
              repairedThreadCount: 0,
              skippedAttachmentCount: 0,
            });
          }
          continue;
        }

        for (const threadId of plan.threadIds) {
          if (importedThreadIds.has(threadId)) continue;
          const plannedProjection = plan.v2Projections?.get(threadId);
          const sourceFork = plannedProjection?.thread.forkedFrom;
          const v2Projection =
            sourceFork?.type === "run" && !importedThreadIds.has(sourceFork.threadId)
              ? (plan.v2MaterializedFallbacks?.get(threadId) ?? plannedProjection)
              : plannedProjection;

          const attachmentsOutcome = yield* Effect.exit(
            copyThreadAttachments({
              events: plan.events,
              ...(v2Projection === undefined ? {} : { v2Projection }),
              threadId,
              sourceAttachmentsDir,
              targetAttachmentsDir: config.attachmentsDir,
            }).pipe(Effect.provideService(PhysicalFileSystem.PhysicalFileSystem, physical)),
          );
          if (attachmentsOutcome._tag === "Failure") {
            failedThreadCount += 1;
            yield* Effect.logWarning("Could not stage a legacy T3 thread's attachments", {
              projectId: sourceProjectId,
              threadId,
              cause: attachmentsOutcome.cause,
            });
            continue;
          }

          const events = prepareThreadEvents({
            plan,
            targetProjectId,
            threadId,
            includeProject,
            unavailableAttachmentPaths: attachmentsOutcome.value,
          });
          const continuation = plan.continuations.get(threadId);
          const outcome = yield* Effect.exit(
            plan.v2Projections?.has(threadId)
              ? (includeProject
                  ? importHistoricalEvents(prepareProjectEvents(plan))
                  : Effect.void
                ).pipe(
                  Effect.andThen(
                    importV2History(v2Projection!, targetProjectId, attachmentsOutcome.value),
                  ),
                )
              : importHistoricalEvents(
                  events,
                  continuation === undefined ? undefined : { continuation },
                ),
          );
          if (outcome._tag === "Failure") {
            failedThreadCount += 1;
            yield* Effect.logWarning("Could not import a legacy T3 thread", {
              projectId: sourceProjectId,
              threadId,
              cause: outcome.cause,
            });
            continue;
          }

          importedThreadCount += 1;
          skippedAttachmentCount += attachmentsOutcome.value.size;
          importedThreadIds.add(threadId);
          if (includeProject) {
            includeProject = false;
            importedProjectIds.add(sourceProjectId);
          }
          yield* Effect.yieldNow;
        }

        for (const threadId of plan.repairThreadIds) {
          const continuation = plan.continuations.get(threadId);
          const events = plan.repairEvents.get(threadId) ?? [];
          const continuationNeedsRepair =
            continuation !== undefined &&
            destination.continuationKeys.get(threadId) !==
              legacyContinuationKey({
                providerName: continuation.provider,
                providerInstanceId: continuation.providerInstanceId,
                resumeCursor: continuation.resumeCursor,
              });
          if (events.length === 0 && !continuationNeedsRepair) continue;
          const outcome = yield* Effect.exit(
            (continuationNeedsRepair ? stopActiveProviderSession(threadId) : Effect.void).pipe(
              Effect.andThen(
                plan.v2Projections?.has(threadId)
                  ? importV2History(
                      plan.v2Projections.get(threadId)!,
                      targetProjectId,
                      new Set(),
                      true,
                    )
                  : importHistoricalEvents(
                      events.map(withoutSequence),
                      continuationNeedsRepair && continuation !== undefined
                        ? { continuation }
                        : undefined,
                    ),
              ),
            ),
          );
          if (outcome._tag === "Failure") {
            failedThreadCount += 1;
            yield* Effect.logWarning("Could not repair a legacy T3 thread", {
              projectId: sourceProjectId,
              threadId,
              cause: outcome.cause,
            });
            continue;
          }
          repairedThreadCount += 1;
          yield* Effect.yieldNow;
        }

        if (failedThreadCount > 0) {
          projectResults.push({
            sourceProjectId,
            targetProjectId,
            title: plan.project.title,
            status: "failed",
            threadCount: importedThreadCount,
            repairedThreadCount,
            skippedAttachmentCount,
            detail: `${failedThreadCount} ${failedThreadCount === 1 ? "thread" : "threads"} could not be imported or repaired.`,
          });
          continue;
        }

        if (importedThreadCount === 0 && repairedThreadCount === 0) {
          projectResults.push({
            sourceProjectId,
            targetProjectId,
            title: plan.project.title,
            status: "skipped",
            threadCount: 0,
            repairedThreadCount: 0,
            skippedAttachmentCount: 0,
            detail: "No new work to import.",
          });
          continue;
        }

        projectResults.push({
          sourceProjectId,
          targetProjectId,
          title: plan.project.title,
          status: wasNewProject ? "imported" : "merged",
          threadCount: importedThreadCount,
          repairedThreadCount,
          skippedAttachmentCount,
        });
      }

      const settings = request.includeSettings
        ? yield* Effect.gen(function* () {
            if (!NodeFS.existsSync(sourceSettingsPath)) {
              return { status: "not-found" as const };
            }
            return yield* Effect.try({
              try: () => readLegacyImportPreferences(sourceSettingsPath),
              catch: () =>
                sourceFailure("read-failed", "The environment settings could not be read."),
            }).pipe(
              Effect.flatMap((preferences) => serverSettings.updateSettings(preferences)),
              Effect.as({ status: "imported" as const }),
              Effect.catchCause((cause) =>
                Effect.logWarning("Could not import legacy T3 settings", { cause }).pipe(
                  Effect.as({
                    status: "failed" as const,
                    detail: "The environment settings could not be imported.",
                  }),
                ),
              ),
            );
          })
        : undefined;

      const importedProjects = projectResults.filter(
        (result) =>
          result.status === "imported" || (result.status === "merged" && result.threadCount > 0),
      );
      return {
        sourceKind: "t3-code",
        projects: projectResults,
        ...(settings === undefined ? {} : { settings }),
        importedProjectCount: importedProjects.length,
        importedThreadCount: projectResults.reduce(
          (count, project) => count + project.threadCount,
          0,
        ),
        repairedThreadCount: projectResults.reduce(
          (count, project) => count + project.repairedThreadCount,
          0,
        ),
        skippedAttachmentCount: projectResults.reduce(
          (count, project) => count + project.skippedAttachmentCount,
          0,
        ),
      } satisfies LegacyImportResult;
    });

    return LegacyImportService.of({ importData });
  },
);

const make = Effect.gen(function* () {
  const sessions = yield* ProviderSessionManagerV2;
  const projections = yield* ProjectionStoreV2;
  const stopActiveProviderSession = Effect.fn("LegacyImport.stopActiveProviderSession")(function* (
    threadId: ThreadId,
  ) {
    const projection = yield* projections.getThreadProjection(threadId).pipe(Effect.orDie);
    const sessionIds = new Set(
      projection.providerThreads.flatMap((thread) =>
        thread.providerSessionId === null ? [] : [thread.providerSessionId],
      ),
    );
    yield* Effect.forEach(sessionIds, (id) => sessions.close(id), { discard: true });
  });
  return yield* makeLegacyImportService({
    sourceStateDir: NodePath.join(NodeOS.homedir(), ".t3", "userdata"),
    stopActiveProviderSession,
  });
});

export const layer = Layer.effect(LegacyImportService, make);
