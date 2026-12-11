// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { SERVER_EXIT_CODE_STATE_DIR_OWNED } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
import { CliError } from "effect/cli";

import { MOVED_MARKER_FILE } from "../cloud/serviceProtocol.ts";

export { MOVED_MARKER_FILE };

/**
 * In styal's `userdata`. Whatever opens styal's database without a server's ownership lock, such
 * as a CLI command, holds it shared while the database is open; `styal move-to-t3` holds it
 * exclusively from staging until the mark is written, so nothing writes after the copy is taken.
 */
export const MOVE_FENCE_FILE = "move-to-t3.lock";

export const MovedMarker = Schema.Struct({
  t3Home: Schema.String,
  /** Where the moved data came from, and where Undo puts it back. */
  stageDir: Schema.String,
  /** T3 Code's own data from before the move, if it had any. */
  setAside: Schema.NullOr(Schema.String),
});

export class MovedToT3Error extends Schema.TaggedError<MovedToT3Error>()("MovedToT3Error", {
  stateDir: Schema.String,
}) {
  // Supervisors and the desktop stop restarting, and a service update trial is not rolled back.
  override readonly [Runtime.errorExitCode] = SERVER_EXIT_CODE_STATE_DIR_OWNED;

  override get message(): string {
    return `The data in ${this.stateDir} was moved to T3 Code, so styal no longer opens it: it is kept unchanged for undoing the move. Use T3 Code, or run \`styal move-to-t3 --undo\` to go back to styal.`;
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

export class MoveInProgressError extends Schema.TaggedError<MoveInProgressError>()(
  "MoveInProgressError",
  { stateDir: Schema.String },
) {
  override get message(): string {
    return `\`styal move-to-t3\` is moving the data in ${this.stateDir} to T3 Code right now, so styal does not open it. Try again once the move has finished or been undone.`;
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

/** Fails while the styal data in `stateDir` is moved, or mid-switch, to T3 Code. */
export const refuseMovedHome = Effect.fn("moveToT3.refuseMovedHome")(function* (stateDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (yield* fs.exists(path.join(stateDir, MOVED_MARKER_FILE)))
    return yield* new MovedToT3Error({ stateDir });
});

/** Holds the move fence shared until the scope closes, then refuses a moved home. */
export const holdMoveFence = Effect.fn("moveToT3.holdMoveFence")(function* (stateDir: string) {
  const fence = Effect.sync(() => {
    NodeFS.mkdirSync(stateDir, { recursive: true });
    const db = new NodeSqlite.DatabaseSync(NodePath.join(stateDir, MOVE_FENCE_FILE));
    try {
      // A read inside a transaction keeps SQLite's shared lock until it ends.
      db.exec("PRAGMA busy_timeout = 250; BEGIN;");
      db.prepare("SELECT count(*) FROM sqlite_schema").get();
      return db;
    } catch (cause) {
      db.close();
      if (cause instanceof Error && "errcode" in cause && cause.errcode === 5) return undefined;
      throw cause;
    }
  });
  yield* Effect.acquireRelease(
    fence.pipe(
      Effect.filterOrFail(
        (db) => db !== undefined,
        () => new MoveInProgressError({ stateDir }),
      ),
    ),
    (db) => Effect.sync(() => db.close()),
  );
  yield* refuseMovedHome(stateDir);
});
