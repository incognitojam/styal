import type * as NodeSqlite from "node:sqlite";

export function checkStock(
  db: NodeSqlite.DatabaseSync,
  settingsPath: string,
  progress: (table: string, rows: number, skipped: number) => void,
): string | null;
