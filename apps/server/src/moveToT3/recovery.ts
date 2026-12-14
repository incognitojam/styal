export function forEachStockRecoveryQuery(
  check: (name: string, query: string, remedy: string) => void,
) {
  const p = "orchestration_v2_projection_";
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
    check(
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
}
