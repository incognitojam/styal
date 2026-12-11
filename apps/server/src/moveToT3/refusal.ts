import * as Schema from "effect/Schema";

/**
 * The move stopped before changing anything outside its staging folder. `detail` is for the
 * person at the terminal and may name threads; `report` is written to disk to be shared, so it
 * names only checks, tables, event types and field paths, never stored values.
 */
export class MoveToT3Refusal extends Schema.TaggedError<MoveToT3Refusal>()("MoveToT3Refusal", {
  detail: Schema.String,
  report: Schema.Array(Schema.String),
}) {
  override get message(): string {
    return this.detail;
  }
}
