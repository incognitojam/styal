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

/** Staging stopped on something other than a refusal; the report names only the step. */
export class MoveToT3Failed extends Schema.TaggedError<MoveToT3Failed>()("MoveToT3Failed", {
  cause: Schema.Defect(),
}) {
  override get message(): string {
    const reason = this.cause instanceof Error ? this.cause.message : String(this.cause);
    return `Staging failed: ${reason}\nNothing outside the staging folder changed. Its move-report.txt lists the failed step without your data.`;
  }
}
