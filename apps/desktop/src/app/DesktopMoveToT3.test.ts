import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { farewellPages, moveMode, moveLaunch } from "./DesktopMoveToT3.ts";

it.effect("offers only the opted-in local backend and waits for old homes to start once", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped();
    const stateDir = path.join(baseDir, "userdata");
    const home = { baseDir, stateDir, installVariant: "production" as const };
    const settings = { localEnvironmentEnabled: true, wslOnly: false, wslBackendEnabled: true };
    const preview = { ...home, installVariant: "preview" as const };
    assert.equal(moveMode(undefined, home, settings, true), "off");
    assert.equal(
      moveMode(undefined, { ...home, installVariant: "development" }, settings, true),
      "off",
    );
    assert.equal(moveMode(undefined, preview, settings, false), "off");
    assert.equal(moveMode(undefined, preview, settings, true), "local");
    assert.equal(moveMode("0", preview, settings, true), "off");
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
    const populated = farewellPages(baseDir, moveLaunch(preview));
    assert.isUndefined(populated.intro);
    assert.isDefined(populated.history);
    yield* fs.writeFileString(populated.history!, "");
    assert.isUndefined(farewellPages(baseDir, moveLaunch(preview)).history);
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
      assert.equal(moveLaunch(home).kind, "recover");
      yield* fs.writeFileString(path.join(stateDir, "moved-to-t3.json"), "{}");
      assert.equal(moveLaunch(home).kind, "recover");
      yield* fs.writeFileString(journal, '{"phase":"moved","t3Home":"custom"}');
      assert.deepEqual(farewellPages(baseDir, moveLaunch(home)), {
        intro: undefined,
        history: undefined,
      });
      assert.deepEqual(moveLaunch(home, "other"), { kind: "moved", destination: "custom" });
      yield* fs.writeFileString(journal, "{");
      assert.equal(moveLaunch(home).kind, "recover");
    }).pipe(Effect.provide(NodeServices.layer)),
);
