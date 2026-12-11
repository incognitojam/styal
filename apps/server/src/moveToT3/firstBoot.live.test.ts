// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics globalJsonInEffect:off
// Opt-in: downloads the published stock engine and boots it. STYAL_MOVE_TO_T3_LIVE=1 runs it;
// STYAL_MOVE_TO_T3_ENGINE_CACHE keeps the verified archive between runs.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { describe, it } from "@effect/vitest";
import { cliArchivePlatformKey } from "@t3tools/shared/cliRelease";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { FetchHttpClient } from "effect/http";
import * as SqlClient from "effect/sql/SqlClient";
import { expect } from "vite-plus/test";

import * as NodeServices from "../nodeServices.ts";
import { runAllMigrations } from "../persistence/ForkMigrations.ts";
import { STOCK_ENGINE_ASSETS, STOCK_ENGINE_SOURCES, obtainStockEngine } from "./engine.ts";
import { FIRST_BOOT_TIMING, STAGE_COMPLETE_FILE, firstBootStock } from "./firstBoot.ts";
import { stageMoveToT3 } from "./stage.ts";

const at = "2026-01-01T00:00:00.000Z";
const json = (value: unknown) => JSON.stringify(value).replaceAll("'", "''");
const git = (cwd: string, ...args: string[]) =>
  NodeChildProcess.execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

function treeDigest(root: string) {
  const digests: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true })) {
      const path = NodePath.join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else
        digests[NodePath.relative(root, path)] = NodeCrypto.createHash("sha256")
          .update(NodeFS.readFileSync(path))
          .digest("hex");
    }
  };
  walk(root);
  return digests;
}

const threadPayload = (id: string, deletedAt: string | null) => ({
  id,
  projectId: "p1",
  title: `Thread ${id}`,
  createdBy: "user",
  creationSource: "web",
  providerInstanceId: "codex-work",
  modelSelection: { instanceId: "codex-work", model: "sample" },
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  activeProviderThreadId: null,
  lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null },
  forkedFrom: null,
  createdAt: at,
  updatedAt: at,
  archivedAt: null,
  deletedAt,
});

/**
 * A styal home at ledgers 86/16 whose project is a real Git repository holding the checkpoint
 * ref of a deleted thread, which stock deletes on start whenever it can run Git there.
 */
const makeHome = Effect.fn("makeHome")(function* (root: string) {
  const styalHome = NodePath.join(root, "styal");
  const userdata = NodePath.join(styalHome, "userdata");
  const repo = NodePath.join(root, "repo");
  const providerHome = NodePath.join(root, "codex-home");
  NodeFS.mkdirSync(userdata, { recursive: true });
  NodeFS.mkdirSync(repo);
  NodeFS.mkdirSync(providerHome);
  NodeFS.writeFileSync(NodePath.join(providerHome, "config.toml"), "# synthetic\n");
  git(repo, "init", "-q");
  git(
    repo,
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.test",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    "init",
  );
  const checkpointRef = `refs/t3/checkpoints/${Buffer.from("t2").toString("base64url")}/turn/1`;
  git(repo, "update-ref", checkpointRef, "HEAD");

  const dbPath = NodePath.join(userdata, "statev2.sqlite");
  yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`PRAGMA journal_mode=WAL`;
    yield* sql`PRAGMA synchronous=OFF`;
    yield* runAllMigrations();
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
  const db = new NodeSqlite.DatabaseSync(dbPath);
  try {
    db.exec(
      [
        "legacy-activity-references",
        "legacy-plans-reasoning-imported",
        "legacy-tool-items-rederived",
      ]
        .map(
          (name) =>
            `INSERT INTO orchestration_v2_projection_metadata(projection_name,schema_version,last_sequence,updated_at) VALUES ('${name}',1,0,'${at}');`,
        )
        .join("") +
        `INSERT INTO projection_projects(project_id,title,workspace_root,scripts_json,created_at,updated_at)
           VALUES ('p1','Fixture project','${repo.replaceAll("'", "''")}','[]','${at}','${at}');` +
        (
          [
            ["t1", null],
            ["t2", at],
          ] as const
        )
          .map(
            ([id, deletedAt]) =>
              `INSERT INTO orchestration_v2_projection_threads(thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,deleted_at,payload_json)
                 VALUES ('${id}','p1','Thread ${id}','codex','full-access','default','${at}','${at}',${deletedAt === null ? "NULL" : `'${deletedAt}'`},'${json(threadPayload(id, deletedAt))}');`,
          )
          .join(""),
    );
  } finally {
    db.close();
  }
  NodeFS.writeFileSync(
    NodePath.join(userdata, "settings.json"),
    JSON.stringify({
      projectSettingsFolded: true,
      defaultProjectScripts: [
        {
          id: "s",
          name: "Tidy",
          command: "true",
          icon: "play",
          runOnWorktreeCreate: false,
          runOnSettle: true,
        },
      ],
      providerInstances: {
        "codex-work": { driver: "codex", enabled: true, config: { homePath: providerHome } },
      },
    }),
  );
  NodeFS.writeFileSync(NodePath.join(userdata, "server-owner.sqlite"), "");
  return { root, styalHome, repo, providerHome, checkpointRef };
});

const live = process.env.STYAL_MOVE_TO_T3_LIVE === "1";

describe("first boot on the published stock engine", () => {
  it.live.runIf(live)(
    "boots a converted home, stops it gracefully and by force, and keeps it inside staging",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const platform = yield* HostProcess.Platform;
        const environment = yield* HostProcess.Environment;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "move-first-boot-" });
        const home = yield* makeHome(root);
        const t3Home = NodePath.join(root, "t3");
        const asset =
          STOCK_ENGINE_ASSETS[cliArchivePlatformKey(platform, yield* HostProcess.Architecture)!];
        const archive = yield* obtainStockEngine({
          cacheDir:
            environment.STYAL_MOVE_TO_T3_ENGINE_CACHE ??
            NodePath.join(NodeOS.tmpdir(), "styal-move-to-t3-engine"),
          asset,
          sources: STOCK_ENGINE_SOURCES,
          log: () => {},
        });
        const outside = () => ({
          repo: treeDigest(home.repo),
          providerHome: treeDigest(home.providerHome),
          styal: treeDigest(home.styalHome),
        });
        const before = outside();

        for (const forcedStop of [false, true]) {
          const attempt = forcedStop ? "forced" : "graceful";
          const { stageDir, userdataDir, protectedValues } = yield* Effect.promise(() =>
            stageMoveToT3({
              styalHome: home.styalHome,
              otherStyalHomes: [],
              t3Home,
              allowSettleScripts: true,
              rehearsal: false,
              attempt,
              platform,
              log: () => {},
            }),
          );
          const staged = NodeFS.readFileSync(NodePath.join(userdataDir, "settings.json"));
          const lines: string[] = [];
          const result = yield* firstBootStock({
            stageDir,
            archive,
            asset,
            platform,
            environment,
            protectedValues,
            forcedStop,
            timing: {
              ...FIRST_BOOT_TIMING,
              poll: Duration.millis(500),
              stableFor: Duration.seconds(3),
              settleAtLeast: Duration.seconds(5),
            },
            log: (line) => lines.push(line),
          });

          expect(result.graceful).toBe(!forcedStop);
          expect(result.counts).toEqual({ projects: 1, threads: 2, messages: 0, turnItems: 0 });
          expect(
            JSON.parse(NodeFS.readFileSync(NodePath.join(stageDir, STAGE_COMPLETE_FILE), "utf8")),
          ).toMatchObject({ engine: "0.1.14" });
          expect(NodeFS.readFileSync(NodePath.join(userdataDir, "settings.json"))).toEqual(staged);
          for (const sidecar of ["-wal", "-shm"])
            expect(NodeFS.existsSync(NodePath.join(userdataDir, `statev2.sqlite${sidecar}`))).toBe(
              false,
            );
          const db = new NodeSqlite.DatabaseSync(NodePath.join(userdataDir, "statev2.sqlite"), {
            readOnly: true,
          });
          try {
            expect(
              db.prepare("SELECT max(migration_id) AS n FROM effect_sql_migrations").get()?.n,
            ).toBe(130);
            expect(db.prepare("SELECT count(*) AS n FROM auth_pairing_links").get()?.n).toBe(0);
          } finally {
            db.close();
          }
          // Stock would have deleted this ref, and touched the provider home, had it reached them.
          expect(git(home.repo, "for-each-ref", "--format=%(refname)", "refs/t3/")).toBe(
            home.checkpointRef,
          );
          expect(outside()).toEqual(before);
        }
      }).pipe(
        Effect.scoped,
        Effect.provide([NodeServices.layer, FetchHttpClient.layer, NetService.layer]),
      ),
    600_000,
  );
});
