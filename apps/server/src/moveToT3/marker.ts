import { SERVER_EXIT_CODE_STATE_DIR_OWNED } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
import { CliError } from "effect/cli";

import { MOVED_MARKER_FILE } from "../cloud/serviceProtocol.ts";

export { MOVED_MARKER_FILE };

export const undoScope =
  "Undo restores the previous app data folders. Project files, Git history and provider conversations stay as they are. If you delete or rewind a thread in T3 Code, some earlier diffs and restore points may be unavailable in styal after Undo. T3 Code’s current app data stays separate.";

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
    return `The app data in ${this.stateDir} was moved to T3 Code. Use T3 Code or run move-to-t3 with --undo and --base-dir set to the styal home containing this userdata folder. The move record identifies the T3 Code home. ${undoScope}`;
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
