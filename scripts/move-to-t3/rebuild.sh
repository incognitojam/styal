#!/usr/bin/env bash
# From the repository root, with the upstream tag object and this repo's locked dependencies.
# Supply a cached effect-4.2.0.tgz as $1 to rebuild offline. Append --write to replace the bundle.
set -euo pipefail
tag=c0eed7328db2609e5a535be704e90638aef1c111
mkdir -p .scratch
git check-ignore -q .scratch
work=$(mktemp -d "$PWD/.scratch/stock-decoder-XXXXXX")
trap 'rm -rf -- "$work"' EXIT
git archive "$tag" packages/contracts packages/shared 'packages/provider-*/src/settings.ts' \
  packages/secret-provider-{core,definitions,onepassword} \
  patches/effect@4.2.0.patch LICENSE tsconfig.base.json tsconfig.effect.json | tar x -C "$work"
if [[ $# -gt 0 ]]; then
  cp "$1" "$work/effect.tgz"
else
  curl -fsSL https://registry.npmjs.org/effect/-/effect-4.2.0.tgz -o "$work/effect.tgz"
fi
digest=$(openssl dgst -sha512 -binary "$work/effect.tgz" | openssl base64 -A)
[[ "$digest" == F5lnrhVrAME4UWzeguo4Wi7PEKzWB9hLWa23FU1ZN5j3mY0EgJkLw0Oi+7Xu06IS+ek6Lyhop1lT3mN0+f6yvQ== ]]
mkdir -p "$work/node_modules/effect" "$work/node_modules/@t3tools"
tar xzf "$work/effect.tgz" -C "$work/node_modules/effect" --strip-components=1
patch -s -p1 -d "$work/node_modules/effect" < "$work/patches/effect@4.2.0.patch"
for package in contracts shared secret-provider-core secret-provider-onepassword; do
  ln -s "../../packages/$package" "$work/node_modules/@t3tools/$package"
done
cp scripts/move-to-t3/decoder.mjs "$work/decoder.mjs"
# These pure definitions are private to the tagged server. Extract them without loading its services.
git show "$tag:apps/server/src/serverSettings.ts" > "$work/serverSettings.ts"
{
  cat <<'TS'
import { ServerSettings, ProjectId, ResponseStreamingMode, ProjectSettingsOverrides, keepUnknownOverrideKeys } from "@t3tools/contracts";
import { fromLenientJson } from "./packages/shared/src/schemaJson.ts";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
export { fromLenientJson, PersistedServerSettings, LegacyProviderSettingsJson, readInstanceBinaryPaths, readMcpServerSnippets };
TS
  sed -n '/^const PersistedResponseStreamingMode =/,/^});$/p
          /^const LegacyProviderSettingsJson =/,/^);$/p
          /^function readMcpServerSnippet(/,/^}/p
          /^const withoutUndefined =/,/;$/p
          /^function readMcpServerSnippets(/,/^}/p
          /^function readInstanceBinaryPaths(/,/^}/p' "$work/serverSettings.ts"
} > "$work/stockSettings.ts"
license=$(cat "$work/LICENSE" "$work/node_modules/effect/LICENSE")
esbuild="$PWD/scripts/node_modules/esbuild/bin/esbuild"
[[ $("$esbuild" --version) == 0.28.2 ]]
(cd "$work" && "$esbuild" decoder.mjs --bundle --platform=node --format=esm --target=node22 --minify \
  --banner:js="/*! $license */" --outfile=stock.generated.mjs)
if [[ ${2:-} == --write ]]; then
  cp "$work/stock.generated.mjs" apps/server/src/moveToT3/stock.generated.mjs
else
  cmp "$work/stock.generated.mjs" apps/server/src/moveToT3/stock.generated.mjs
fi
