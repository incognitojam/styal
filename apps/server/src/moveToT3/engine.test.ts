// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientResponse } from "effect/http";
import { expect } from "vite-plus/test";

import * as NodeServices from "../nodeServices.ts";
import { obtainStockEngine } from "./engine.ts";
import { MoveToT3Refusal } from "./refusal.ts";

const isRefusal = Schema.is(MoveToT3Refusal);
const published = Buffer.from("synthetic engine archive");
const asset = {
  file: "t3-test.tar.gz",
  bytes: published.byteLength,
  sha256: NodeCrypto.createHash("sha256").update(published).digest("hex"),
};

/** Serves `bodies[host]` for any path on that host and records each request. */
const serve = (bodies: Record<string, Buffer | number>, requested: string[]) =>
  HttpClient.make((request) =>
    Effect.sync(() => {
      const url = new URL(request.url);
      requested.push(url.toString());
      const body = bodies[url.host] ?? 404;
      return HttpClientResponse.fromWeb(
        request,
        typeof body === "number" ? new Response("", { status: body }) : new Response(body),
      );
    }),
  );

const obtain = (cacheDir: string, bodies: Record<string, Buffer | number>, requested: string[]) =>
  obtainStockEngine({
    cacheDir,
    asset,
    sources: ["https://upstream.test/v0.1.14", "https://mirror.test/v0.1.14"],
    log: () => {},
  }).pipe(Effect.provideService(HttpClient.HttpClient, serve(bodies, requested)));

describe("obtainStockEngine", () => {
  it.effect("refuses an archive that differs from the pinned one and keeps nothing", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cacheDir = yield* fs.makeTempDirectoryScoped({ prefix: "engine-" });
      const tampered = Buffer.from("synthetic engine archivX");
      const requested: string[] = [];

      const error = yield* Effect.flip(
        obtain(cacheDir, { "upstream.test": tampered, "mirror.test": 404 }, requested),
      );

      expect(isRefusal(error)).toBe(true);
      expect(error.message).toContain("upstream.test: size or SHA-256 differs");
      expect(error.message).toContain("mirror.test: HTTP 404");
      expect(requested).toEqual([
        "https://upstream.test/v0.1.14/t3-test.tar.gz",
        "https://mirror.test/v0.1.14/t3-test.tar.gz",
      ]);
      expect(NodeFS.readdirSync(cacheDir)).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("falls back to the next source and reuses only a cached copy that still matches", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cacheDir = yield* fs.makeTempDirectoryScoped({ prefix: "engine-" });
      const requested: string[] = [];
      const bodies = {
        "upstream.test": Buffer.from("x".repeat(asset.bytes + 1)),
        "mirror.test": published,
      };

      const archive = yield* obtain(cacheDir, bodies, requested);
      expect(archive).toBe(NodePath.join(cacheDir, asset.file));
      expect(NodeFS.readFileSync(archive)).toEqual(published);
      expect(NodeFS.readdirSync(cacheDir)).toEqual([asset.file]);
      expect(requested).toHaveLength(2);

      yield* obtain(cacheDir, bodies, requested);
      expect(requested).toHaveLength(2);

      NodeFS.writeFileSync(archive, "synthetic engine archivX");
      yield* obtain(cacheDir, bodies, requested);
      expect(requested).toHaveLength(4);
      expect(NodeFS.readFileSync(archive)).toEqual(published);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("lets two moves that find the same damaged copy both end with the verified one", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cacheDir = yield* fs.makeTempDirectoryScoped({ prefix: "engine-" });
      NodeFS.writeFileSync(NodePath.join(cacheDir, asset.file), "damaged");
      const bodies = { "upstream.test": published };

      const archives = yield* Effect.all(
        [obtain(cacheDir, bodies, []), obtain(cacheDir, bodies, [])],
        { concurrency: 2 },
      );

      expect(archives).toEqual([
        NodePath.join(cacheDir, asset.file),
        NodePath.join(cacheDir, asset.file),
      ]);
      expect(NodeFS.readFileSync(archives[0])).toEqual(published);
      expect(NodeFS.readdirSync(cacheDir)).toEqual([asset.file]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
