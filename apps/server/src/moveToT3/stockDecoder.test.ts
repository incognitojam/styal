// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";

import { expect, it } from "vite-plus/test";

it("ships the decoder reproduced by scripts/move-to-t3/rebuild.sh from stock v0.1.14", () => {
  const bundle = NodeFS.readFileSync(new URL("./stock.generated.mjs", import.meta.url));
  expect(NodeCrypto.createHash("sha256").update(bundle).digest("hex")).toBe(
    "cb9dbbbee5bc07efe7954670390d117de7a655deddc8bfa0a72b98c6f0a38207",
  );
});
