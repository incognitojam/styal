// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";

import { expect, it } from "vite-plus/test";

it("ships the decoder reproduced by scripts/move-to-t3/rebuild.sh from stock v0.1.14", () => {
  const bundle = NodeFS.readFileSync(new URL("./stock.generated.mjs", import.meta.url));
  expect(NodeCrypto.createHash("sha256").update(bundle).digest("hex")).toBe(
    "1934f3078bd67a3a736b3217c5ac8ff919f43b704ce3ab4d2351d73543256835",
  );
});
