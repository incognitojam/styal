// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";

import { expect, it } from "vite-plus/test";

it("ships the decoder reproduced by scripts/move-to-t3/rebuild.sh from stock v0.1.14", () => {
  const bundle = NodeFS.readFileSync(new URL("./stock.generated.mjs", import.meta.url));
  expect(NodeCrypto.createHash("sha256").update(bundle).digest("hex")).toBe(
    "23dc98ecb6a22e5c357993f6120c42a43cd5be845f8827f1f1735feaa0343bb0",
  );
});
