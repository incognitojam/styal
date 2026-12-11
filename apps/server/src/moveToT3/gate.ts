// @effect-diagnostics nodeBuiltinImport:off
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { forEachStockRecoveryQuery } from "./recovery.ts";
import { MoveToT3Refusal } from "./refusal.ts";
import { checkStock } from "./stock.generated.mjs";

const stockRecoveryChecks = {
  "live-runs": `SELECT 1 FROM orchestration_v2_projection_runs WHERE status IN ('pending','queued','preparing','starting','running','waiting') LIMIT 1`,
  streaming: `SELECT 1 FROM orchestration_v2_projection_messages WHERE streaming<>0 LIMIT 1`,
  schedules: `SELECT 1 FROM scheduled_tasks WHERE enabled<>0 LIMIT 1`,
  "auto-resume": `SELECT 1 FROM orchestration_v2_projection_threads WHERE json_extract(payload_json,'$.limitRecovery.autoResume')=1 LIMIT 1`,
  "pr-watches": `SELECT 1 FROM orchestration_v2_projection_threads t, json_each(t.payload_json,'$.pullRequests') p WHERE json_type(p.value,'$.watch')='object' LIMIT 1`,
  "pending-effects": `SELECT 1 FROM orchestration_v2_effect_outbox WHERE status IN ('pending','running') LIMIT 1`,
  "environment-links": `SELECT 1 FROM peer_environment_links LIMIT 1`,
  "pending-settle-scripts": `SELECT 1 FROM pending_settle_scripts LIMIT 1`,
} as const;

/** The first of stock's recovery and dispatch checks that finds a row, by name. */
export function firstOutstandingRecovery(db: NodeSqlite.DatabaseSync) {
  let found: string | undefined;
  const check = (name: string, sql: string) => {
    if (found === undefined && db.prepare(sql).get()) found = name;
  };
  forEachStockRecoveryQuery((name, query) => check(name, `SELECT 1 FROM (${query}) LIMIT 1`));
  const migration = db.prepare("SELECT max(migration_id) AS n FROM effect_sql_migrations").get();
  for (const [name, sql] of Object.entries(stockRecoveryChecks)) {
    // Stock creates this queue at migration 129 on first boot.
    if (name === "pending-settle-scripts" && Number(migration?.n) < 129) continue;
    check(name, sql);
  }
  return found;
}

export function checkStockHome(
  userdata: string,
  progress: (table: string, rows: number, skipped: number) => void,
) {
  const db = new NodeSqlite.DatabaseSync(NodePath.join(userdata, "statev2.sqlite"), {
    readOnly: true,
  });
  try {
    db.exec("BEGIN");
    const issue = checkStock(db, NodePath.join(userdata, "settings.json"), progress);
    if (issue !== null)
      throw new MoveToT3Refusal({
        detail: "T3 Code v0.1.14 could not read the staged data. See move-report.txt: " + issue,
        report: [issue],
      });
    const outstanding = firstOutstandingRecovery(db);
    if (outstanding !== undefined)
      throw new MoveToT3Refusal({
        detail: "Staged data would trigger stock recovery: " + outstanding,
        report: [outstanding],
      });
  } finally {
    db.close();
  }
}
