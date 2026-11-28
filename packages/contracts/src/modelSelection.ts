import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderOptionSelections } from "./model.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

const ModelSelectionWire = Schema.Struct({
  instanceId: ProviderInstanceId,
  model: TrimmedNonEmptyString,
  options: Schema.optionalKey(ProviderOptionSelections),
});

const ModelSelectionSource = Schema.Struct({
  provider: Schema.optional(Schema.Unknown),
  instanceId: Schema.optional(Schema.Unknown),
  model: Schema.Unknown,
  options: Schema.optional(Schema.Unknown),
});

const ModelSelectionInputWire = Schema.Struct({
  ...ModelSelectionWire.fields,
  instanceId: Schema.optionalKey(ProviderInstanceId),
});

export const ModelSelectionInput = ModelSelectionSource.pipe(
  Schema.decodeTo(
    ModelSelectionInputWire,
    SchemaTransformation.transformEffect({
      decode: (raw) => {
        const instanceIdSource = raw.instanceId !== undefined ? raw.instanceId : raw.provider;
        const base: Record<string, unknown> = {
          ...(instanceIdSource === undefined ? {} : { instanceId: instanceIdSource }),
          model: raw.model,
        };
        if (raw.options !== undefined) base.options = raw.options;
        return Effect.succeed(base as typeof ModelSelectionInputWire.Encoded);
      },
      encode: (value) => {
        const base: Record<string, unknown> = {
          instanceId: value.instanceId,
          model: value.model,
        };
        if (value.options !== undefined) base.options = value.options;
        return Effect.succeed(base as typeof ModelSelectionSource.Encoded);
      },
    }),
  ),
);
export type ModelSelectionInput = typeof ModelSelectionInput.Type;

export const ModelSelection = ModelSelectionInput.pipe(Schema.decodeTo(ModelSelectionWire));
export type ModelSelection = typeof ModelSelection.Type;
