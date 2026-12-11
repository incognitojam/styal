// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";

import { cliArchiveTarCommand, type CliArchivePlatformKey } from "@t3tools/shared/cliRelease";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { MoveToT3Refusal } from "./refusal.ts";

export const STOCK_ENGINE_VERSION = "0.1.14";

export interface StockEngineAsset {
  readonly file: string;
  readonly bytes: number;
  readonly sha256: string;
}

/**
 * Stock T3 Code v0.1.14's standalone CLI archives (tag c0eed7328db2609e5a535be704e90638aef1c111),
 * the exact engine the move was verified with. Values from the release's SHA256SUMS, which match
 * GitHub's asset digests.
 */
export const STOCK_ENGINE_ASSETS: Record<CliArchivePlatformKey, StockEngineAsset> = {
  "darwin-arm64": {
    file: "t3-0.1.14-darwin-arm64.tar.gz",
    bytes: 150171916,
    sha256: "3c81a83ff430ab595097d573b78adeb4b2106b981bba0ea1f8d138af7c7260ab",
  },
  "linux-arm64": {
    file: "t3-0.1.14-linux-arm64.tar.gz",
    bytes: 171777516,
    sha256: "33044030a98677fd09fc47eb2ad01eea166c53416be25fe46269c97fe27c82af",
  },
  "linux-x64": {
    file: "t3-0.1.14-linux-x64.tar.gz",
    bytes: 179178023,
    sha256: "fa7dac81fc43fe23a0fca9aff1dfbbd3aee1c34de8081a5c3055246153ced0d2",
  },
  "win32-arm64": {
    file: "t3-0.1.14-win32-arm64.zip",
    bytes: 138902275,
    sha256: "e2fe866a98ed8bf2465978ab0cc0f59b8c8d384cda3641faf8db3deeea735380",
  },
  "win32-x64": {
    file: "t3-0.1.14-win32-x64.zip",
    bytes: 167757570,
    sha256: "75b0a2e92c6b999c4daa55fc18e9d9291a6aff66d43dcedf99d3c0dab9ffc923",
  },
};

/** Release folders that serve the assets under their own names, tried in order. */
export const STOCK_ENGINE_SOURCES = [
  "https://github.com/pingdotgg/t3code/releases/download/v0.1.14",
];

const refuse = (detail: string, report: ReadonlyArray<string>) =>
  new MoveToT3Refusal({ detail, report });

const fileSha256 = Effect.fn("moveToT3.engine.fileSha256")(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;
  const hash = NodeCrypto.createHash("sha256");
  yield* Stream.runForEach(fs.stream(path), (chunk) => Effect.sync(() => hash.update(chunk)));
  return hash.digest("hex");
});

/**
 * Returns the verified archive in `cacheDir`, downloading it when the cache has no good copy.
 * A copy is used only when its size and SHA-256 match `asset`; anything else is replaced.
 */
export const obtainStockEngine = Effect.fn("moveToT3.obtainStockEngine")(function* (input: {
  readonly cacheDir: string;
  readonly asset: StockEngineAsset;
  readonly sources: ReadonlyArray<string>;
  readonly log: (line: string) => void;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const http = yield* HttpClient.HttpClient;
  const { asset } = input;
  const archive = path.join(input.cacheDir, asset.file);
  yield* fs.makeDirectory(input.cacheDir, { recursive: true, mode: 0o700 });
  // A damaged copy stays until a verified one is renamed over it, so a second move reading the
  // cache at the same time never loses a copy the first one just published.
  if ((yield* fs.exists(archive)) && (yield* fileSha256(archive)) === asset.sha256) return archive;
  const failures: string[] = [];
  for (const source of input.sources) {
    const host = new URL(source).host;
    input.log(`Downloading the T3 Code v0.1.14 engine from ${host}.`);
    // Each attempt writes its own file, so a second move downloading at once cannot touch it.
    const partial = `${archive}.${NodeCrypto.randomUUID()}.partial`;
    const hash = NodeCrypto.createHash("sha256");
    let bytes = 0;
    const outcome = yield* http.execute(HttpClientRequest.get(`${source}/${asset.file}`)).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap((response) =>
        response.stream.pipe(
          Stream.tap((chunk) => {
            bytes += chunk.byteLength;
            hash.update(chunk);
            return bytes > asset.bytes
              ? Effect.fail("larger than the published archive" as const)
              : Effect.void;
          }),
          Stream.run(fs.sink(partial, { flag: "wx", mode: 0o600 })),
        ),
      ),
      Effect.timeout("45 minutes"),
      Effect.as(null),
      Effect.catch((error) =>
        Effect.succeed(
          typeof error === "string"
            ? error
            : error._tag === "TimeoutError"
              ? "timed out"
              : error._tag === "HttpClientError" && error.reason._tag === "StatusCodeError"
                ? `HTTP ${error.reason.response.status}`
                : "download failed",
        ),
      ),
      Effect.flatMap((failure) => {
        const problem =
          failure ??
          (bytes !== asset.bytes || hash.digest("hex") !== asset.sha256
            ? "size or SHA-256 differs from the published archive"
            : null);
        // Only verified bytes are ever published under the archive's name.
        return problem === null
          ? Effect.as(fs.rename(partial, archive), null)
          : Effect.succeed(problem);
      }),
      // Also on interruption.
      Effect.ensuring(Effect.ignore(fs.remove(partial, { force: true }))),
    );
    if (outcome === null) return archive;
    failures.push(`${host}: ${outcome}`);
  }
  return yield* refuse(
    `Could not get the T3 Code v0.1.14 engine the move starts once to check your data:\n${failures.map((line) => `  ${line}`).join("\n")}\nCheck your internet connection and retry. Nothing changed.`,
    failures.map((line) => `Engine download from ${line}`),
  );
});

/** Re-checks the cached archive, unpacks it into `into` and returns the `t3` executable. */
export const unpackStockEngine = Effect.fn("moveToT3.unpackStockEngine")(function* (input: {
  readonly archive: string;
  readonly asset: StockEngineAsset;
  readonly into: string;
  readonly platform: NodeJS.Platform;
  readonly environment: Readonly<Record<string, string | undefined>>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  if ((yield* fileSha256(input.archive)) !== input.asset.sha256)
    return yield* refuse(
      "The downloaded T3 Code engine changed after it was checked. Retry the move. Nothing changed.",
      ["Engine archive changed after download"],
    );
  yield* fs.makeDirectory(input.into, { mode: 0o700 });
  const tar = cliArchiveTarCommand(input.platform, input.environment);
  const code = yield* spawner.exitCode(
    ChildProcess.make(tar, ["-xf", input.archive, "-C", input.into]),
  );
  const folder = input.asset.file.replace(/\.(tar\.gz|zip)$/u, "");
  const executable = path.join(input.into, folder, input.platform === "win32" ? "t3.exe" : "t3");
  if (code !== 0 || !(yield* fs.exists(executable)))
    return yield* refuse(
      "Could not unpack the T3 Code engine. Check free disk space, then retry. Nothing changed.",
      ["Engine archive did not unpack"],
    );
  return executable;
});
