// @effect-diagnostics nodeBuiltinImport:off - Observe the history subprocess exit.
import * as NodeEvents from "node:events";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { startHistory, farewellPages, moveMode, moveLaunch } from "./DesktopMoveToT3.ts";

it.effect("gates Move by build and waits for older homes to upgrade", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped();
    const stateDir = path.join(baseDir, "userdata");
    const home = {
      baseDir,
      stateDir,
      isPackaged: true,
      installVariant: "production" as const,
      appVersion: "0.1.10-nightly.20261214.1",
    };
    const stable = { ...home, appVersion: "0.1.10" };
    const settings = { localEnvironmentEnabled: true, wslOnly: false, wslBackendEnabled: true };
    const preview = { ...home, installVariant: "preview" as const };
    assert.equal(moveMode(undefined, home, settings, false, "nightly"), "local");
    assert.equal(moveMode("0", home, settings, false, "nightly"), "off");
    assert.equal(
      moveMode(undefined, { ...home, isPackaged: false }, settings, false, "nightly"),
      "off",
    );
    assert.equal(moveMode(undefined, preview, settings, false, "nightly"), "off");
    assert.equal(moveMode(undefined, home, settings, true), "off");
    assert.equal(
      moveMode(undefined, { ...home, installVariant: "development" }, settings, true),
      "off",
    );
    assert.equal(moveMode(undefined, preview, settings, false), "off");
    assert.equal(moveMode(undefined, preview, settings, true), "local");
    assert.equal(moveMode("0", preview, settings, true), "off");
    assert.equal(moveMode(undefined, stable, settings, false, "recovery"), "recovery");
    assert.equal(moveMode(undefined, stable, settings, false, "nightly"), "recovery");
    assert.equal(moveMode("1", stable, settings, false, "recovery"), "local");
    assert.equal(moveMode("0", stable, settings, false, "recovery"), "off");
    const intro = farewellPages(baseDir, moveLaunch(preview));
    assert.isDefined(intro.intro);
    assert.isUndefined(intro.history);
    yield* fs.writeFileString(intro.intro!, "");
    assert.isUndefined(farewellPages(baseDir, moveLaunch(preview)).intro);
    assert.equal(moveLaunch(preview).kind, "setup");
    assert.equal(moveLaunch(preview, "other").kind, "other");
    assert.equal(moveMode("1", home, { ...settings, localEnvironmentEnabled: false }), "other");
    assert.equal(moveMode("1", home, { ...settings, wslOnly: true }), "other");
    assert.equal(moveMode("1", { ...home, stateDir: path.join(baseDir, "dev") }, settings), "off");
    assert.equal(moveMode("1", home, settings), "local");
    assert.equal(moveLaunch(home).kind, "start");
    yield* fs.makeDirectory(stateDir);
    yield* fs.writeFileString(path.join(stateDir, "state.sqlite"), "");
    assert.equal(moveLaunch(home).kind, "upgrade");
    assert.equal(moveLaunch(preview).kind, "upgrade");
    yield* fs.writeFileString(path.join(stateDir, "statev2.sqlite"), "");
    assert.equal(moveLaunch(home).kind, "offer");
    assert.equal(moveLaunch(stable, "recovery").kind, "start");
    const populated = farewellPages(baseDir, moveLaunch(preview));
    assert.isUndefined(populated.intro);
    assert.isDefined(populated.history);
    yield* fs.writeFileString(path.join(baseDir, "move-history-seen"), "");
    const retry = farewellPages(baseDir, moveLaunch(preview));
    assert.isDefined(retry.history, "stats remain available on request after the first visit");
    assert.isTrue(retry.history!.seen);
    assert.isFalse(populated.history!.seen);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "keeps interrupted switches out of startup and uses the recorded destination after a move",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped();
      const stateDir = path.join(baseDir, "userdata");
      const home = { baseDir, stateDir, installVariant: "preview" as const };
      const journal = path.join(baseDir, "move-to-t3-journal.json");
      yield* fs.makeDirectory(stateDir);
      yield* fs.writeFileString(journal, '{"phase":"switching"}');
      assert.deepEqual(farewellPages(baseDir, moveLaunch(home)), {
        intro: undefined,
        history: undefined,
      });
      assert.equal(moveLaunch(home, "recovery").kind, "recover");
      yield* fs.writeFileString(path.join(stateDir, "moved-to-t3.json"), "{}");
      assert.equal(moveLaunch(home).kind, "recover");
      yield* fs.writeFileString(journal, '{"phase":"moved","t3Home":"custom"}');
      assert.deepEqual(farewellPages(baseDir, moveLaunch(home)), {
        intro: undefined,
        history: undefined,
      });
      assert.deepEqual(moveLaunch(home, "recovery"), { kind: "moved", destination: "custom" });
      assert.deepEqual(moveLaunch(home, "other"), { kind: "moved", destination: "custom" });
      yield* fs.writeFileString(journal, "{");
      assert.equal(moveLaunch(home).kind, "recover");
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("stops the optional history child even when it handles SIGTERM", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped();
    const backendEntryPath = path.join(baseDir, "history.mjs");
    yield* fs.writeFileString(
      backendEntryPath,
      `
      process.on("SIGTERM", () => process.exit(42));
      process.stdin.resume();
      process.stderr.write("ready");
    `,
    );
    yield* Effect.promise(async () => {
      const controller = new AbortController();
      const request = startHistory({ baseDir, backendEntryPath }, controller.signal);
      const result = request.catch(() => undefined);
      await NodeEvents.EventEmitter.once(request.child.stderr!, "data");
      controller.abort();
      await result;
      assert.isNull(request.child.exitCode);
      assert.equal(request.child.signalCode, "SIGKILL");
      assert.throws(() => startHistory({ baseDir, backendEntryPath }, controller.signal), /abort/i);

      const completed = new AbortController();
      const finished = startHistory({ baseDir, backendEntryPath }, completed.signal);
      finished.child.stdin!.end();
      await finished;
      assert.isEmpty(NodeEvents.EventEmitter.getEventListeners(completed.signal, "abort"));
      completed.abort();
      assert.equal(finished.child.exitCode, 0);
    });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live.each(["abort", "timeout"])("removes comparison copies on %s", (reason) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped();
    const sibling = path.join(baseDir, "sibling");
    yield* fs.writeFileString(sibling, "untouched");
    const backendEntryPath = path.join(baseDir, "scan.mjs");
    yield* fs.writeFileString(
      backendEntryPath,
      `
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const dir=fs.mkdtempSync(path.join(os.tmpdir(),"move-history-"));
fs.writeFileSync(path.join(dir,"0.sqlite"),"copy");
process.stderr.write(dir);
process.stdin.resume();
`,
    );
    const dir = yield* Effect.promise(async () => {
      const controller = new AbortController();
      const request = startHistory({ baseDir, backendEntryPath }, controller.signal, {
        profile: baseDir,
        timeout: reason === "timeout" ? 1000 : 30000,
      });
      const result = request.catch((cause: unknown) => cause);
      const [dir] = await NodeEvents.EventEmitter.once(request.child.stderr!, "data");
      if (reason === "abort" || !String(dir).startsWith(baseDir)) controller.abort();
      const error = await result;
      if (reason === "timeout") assert.match(String(error), /timed out/i);
      else assert.notMatch(String(error), /timed out/i);
      return String(dir);
    });
    assert.isTrue(dir.startsWith(baseDir));
    assert.isFalse(yield* fs.exists(dir));
    assert.equal(yield* fs.readFileString(sibling), "untouched");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
