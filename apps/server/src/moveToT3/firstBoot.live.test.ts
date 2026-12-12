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
import type { GuardedEngine, ParentGuard } from "./parentGuard.ts";
import { MoveToT3Refusal } from "./refusal.ts";
import { stageMoveToT3 } from "./stage.ts";

const at = "2026-01-01T00:00:00.000Z";
const json = (value: unknown) => JSON.stringify(value).replaceAll("'", "''");
// Run from the repository's parent: on Windows a bare `git` run inside the repository would be
// the recording one the fixture places there.
const git = (repo: string, ...args: string[]) =>
  NodeChildProcess.execFileSync("git", ["-C", repo, ...args], {
    cwd: NodePath.dirname(repo),
    encoding: "utf8",
  }).trim();
const windows = HostProcess.Platform.defaultValue() === "win32";

/** Every file under `root`, `.git` included, by content; links by target. */
function treeDigest(root: string) {
  const digests: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true })) {
      const path = NodePath.join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isSymbolicLink())
        digests[NodePath.relative(root, path)] = NodeFS.readlinkSync(path);
      else
        digests[NodePath.relative(root, path)] = NodeCrypto.createHash("sha256")
          .update(NodeFS.readFileSync(path))
          .digest("hex");
    }
  };
  walk(root);
  return digests;
}

const thread = (id: string, extra: Record<string, unknown> = {}) => ({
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
  deletedAt: null,
  ...extra,
});
const run = (id: string, threadId: string) => ({
  id,
  threadId,
  ordinal: 1,
  providerInstanceId: "codex-work",
  modelSelection: { instanceId: "codex-work", model: "sample" },
  providerThreadId: null,
  userMessageId: `m-${id}`,
  rootNodeId: null,
  activeAttemptId: null,
  status: "completed",
  requestedAt: at,
  startedAt: at,
  completedAt: at,
  checkpointId: null,
  contextHandoffId: null,
});

/**
 * A styal home with decoys stock would touch if it could: a repository and worktree of a
 * finished delegated thread, a deleted thread's checkpoint ref, a provider home and binary, a
 * settle script, and recording CLIs first on the mover's PATH and inside the repository.
 */
const makeHome = Effect.fn("makeHome")(function* (root: string) {
  const styalHome = NodePath.join(root, "styal");
  const userdata = NodePath.join(styalHome, "userdata");
  const decoy = NodePath.join(root, "decoy");
  const repo = NodePath.join(decoy, "repo");
  const worktree = NodePath.join(decoy, "worktree");
  const providerHome = NodePath.join(decoy, "codex-home");
  const home = NodePath.join(decoy, "home");
  const bin = NodePath.join(decoy, "bin");
  const calls = NodePath.join(root, "calls.log");
  for (const dir of [userdata, repo, providerHome, bin, NodePath.join(home, ".codex")])
    NodeFS.mkdirSync(dir, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(providerHome, "config.toml"), "# decoy\n");
  NodeFS.writeFileSync(NodePath.join(home, ".codex", "auth.json"), "{}\n");
  for (const name of ["git", "gh", "codex", "claude", "opencode", "cursor-agent", "node"])
    if (windows)
      NodeFS.writeFileSync(
        NodePath.join(bin, `${name}.cmd`),
        `@echo ${name} %*>>"${calls}"\r\n@exit /b 1\r\n`,
      );
    else
      NodeFS.writeFileSync(
        NodePath.join(bin, name),
        `#!/bin/sh\necho "${name} $*" >> '${calls}'\nexit 1\n`,
        {
          mode: 0o755,
        },
      );
  // Stock runs Git with the repository as its working folder; Windows looks there first for a
  // bare `git`. This one records its use: Node copied as git.exe runs the script named by its
  // first argument, which is `rev-parse` for stock's checkpoint inspection.
  if (windows) {
    NodeFS.copyFileSync(process.execPath, NodePath.join(repo, "git.exe"));
    NodeFS.writeFileSync(
      NodePath.join(repo, "rev-parse"),
      `require("node:fs").appendFileSync(${JSON.stringify(calls)}, "repo-local git " + process.argv.slice(2).join(" ") + "\\n");`,
    );
  } else
    NodeFS.writeFileSync(
      NodePath.join(repo, "git"),
      `#!/bin/sh\necho "repo-local git $*" >> '${calls}'\nexit 1\n`,
      {
        mode: 0o755,
      },
    );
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
  git(repo, "worktree", "add", "-q", worktree);
  git(
    repo,
    "update-ref",
    `refs/t3/checkpoints/${Buffer.from("t-deleted").toString("base64url")}/turn/1`,
    "HEAD",
  );

  const dbPath = NodePath.join(userdata, "statev2.sqlite");
  yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`PRAGMA journal_mode=WAL`;
    yield* sql`PRAGMA synchronous=OFF`;
    yield* runAllMigrations();
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
  const threads = [
    thread("t-live"),
    thread("t-deleted", { deletedAt: at }),
    thread("t-delegated", {
      worktreePath: worktree,
      branch: "worktree",
      delegatedFrom: {
        environmentId: "env-elsewhere",
        threadId: "t-remote",
        title: "Remote parent",
      },
    }),
  ];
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
        threads
          .map(
            (
              t,
            ) => `INSERT INTO orchestration_v2_projection_threads(thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,deleted_at,payload_json)
               VALUES ('${t.id}','p1','${t.title}','codex','full-access','default','${at}','${at}',${t.deletedAt === null ? "NULL" : `'${at}'`},'${json(t)}');
             INSERT INTO orchestration_v2_projection_runs(run_id,thread_id,ordinal,provider,status,requested_at,completed_at,payload_json)
               VALUES ('r-${t.id}','${t.id}',1,'codex','completed','${at}','${at}','${json(run(`r-${t.id}`, t.id))}');`,
          )
          .join(""),
    );
  } finally {
    db.close();
  }
  const secret = { name: "OPENAI_API_KEY", value: "", sensitive: true, valueRedacted: true };
  NodeFS.mkdirSync(NodePath.join(userdata, "secrets"));
  NodeFS.writeFileSync(
    NodePath.join(
      userdata,
      "secrets",
      `provider-env-${Buffer.from("codex-work").toString("base64url")}-${Buffer.from(secret.name).toString("base64url")}.bin`,
    ),
    "synthetic-protected-value",
  );
  NodeFS.writeFileSync(
    NodePath.join(userdata, "settings.json"),
    JSON.stringify({
      projectSettingsFolded: true,
      defaultProjectScripts: [
        {
          id: "s",
          name: "Tidy",
          command: windows ? `echo settle>>"${calls}"` : `echo settle >> '${calls}'`,
          icon: "play",
          runOnWorktreeCreate: false,
          runOnSettle: true,
        },
      ],
      providerInstances: {
        "codex-work": {
          driver: "codex",
          enabled: true,
          environment: [secret],
          config: {
            homePath: providerHome,
            binaryPath: NodePath.join(bin, windows ? "codex.cmd" : "codex"),
          },
        },
      },
    }),
  );
  NodeFS.writeFileSync(NodePath.join(userdata, "server-owner.sqlite"), "");
  return { styalHome, decoy, repo, home, bin, calls };
});

const live = process.env.STYAL_MOVE_TO_T3_LIVE === "1";

describe("first boot on the published stock engine", () => {
  it.live.runIf(live)(
    "boots a converted home, stops it on request and by ending it, and touches nothing outside staging",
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
        // The mover's own environment, with the decoys first on its PATH.
        const moverEnvironment = {
          ...environment,
          PATH: `${home.bin}${NodePath.delimiter}${environment.PATH ?? ""}`,
          HOME: home.home,
          USERPROFILE: home.home,
        };
        const outside = () => ({
          decoys: treeDigest(home.decoy),
          refs: git(home.repo, "for-each-ref", "--format=%(refname) %(objectname)"),
          worktrees: git(home.repo, "worktree", "list", "--porcelain"),
          styal: treeDigest(home.styalHome),
        });
        // Controls: a bare `git` started in the repository runs the recording one there, unless
        // the starting process has NoDefaultCurrentDirectoryInExePath set, as the engine does.
        if (windows) {
          const bareGit = (switchedOff: boolean) =>
            NodeChildProcess.spawnSync(
              process.execPath,
              [
                "-e",
                'require("node:child_process").spawnSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"])',
              ],
              {
                cwd: home.repo,
                env: {
                  SystemRoot: environment.SystemRoot,
                  PATH: home.bin,
                  ...(switchedOff ? { NoDefaultCurrentDirectoryInExePath: "1" } : {}),
                },
              },
            );
          bareGit(true);
          expect(NodeFS.existsSync(home.calls)).toBe(false);
          bareGit(false);
          expect(NodeFS.readFileSync(home.calls, "utf8")).toContain(
            "repo-local git --path-format=absolute",
          );
          NodeFS.rmSync(home.calls);
        }
        const before = outside();

        for (const forcedStop of [false, true]) {
          const { stageDir, userdataDir, protectedValues } = yield* Effect.promise(() =>
            stageMoveToT3({
              styalHome: home.styalHome,
              otherStyalHomes: [],
              t3Home,
              allowSettleScripts: true,
              rehearsal: false,
              attempt: forcedStop ? "ended" : "exited",
              platform,
              log: () => {},
            }),
          );
          const stagedSettings = NodeFS.readFileSync(NodePath.join(userdataDir, "settings.json"));
          const stagedSecrets = treeDigest(NodePath.join(userdataDir, "secrets"));
          const lines: string[] = [];
          const result = yield* firstBootStock({
            stageDir,
            archive,
            asset,
            platform,
            environment: moverEnvironment,
            protectedValues,
            forcedStop,
            timing: {
              ...FIRST_BOOT_TIMING,
              poll: Duration.millis(500),
              stableFor: Duration.seconds(3),
              settleAtLeast: Duration.seconds(5),
            },
            // Stands in for a share: the fixture repository, its worktree and checkpoints count
            // as on a network drive, which the boot warns about and goes on with.
            findNetworkPaths: (paths) => ({
              paths: paths.filter((path) => path.startsWith(home.decoy)),
              complete: true,
            }),
            log: (line) => lines.push(line),
          });

          expect(lines.join("\n")).toContain(
            "1 project is on a network drive, as far as the system says:\n  Fixture project\nWhile T3 Code checks your data it reads project folders",
          );
          expect(result.projectsOnNetworkDrives).toBe(1);
          expect(NodeFS.existsSync(NodePath.join(stageDir, "move-report.txt"))).toBe(false);
          expect(result.stop).toBe(forcedStop ? "ended" : "exited");
          expect(result.threadsSettledAtFirstBoot).toBe(1);
          expect(result.counts).toEqual({ projects: 1, threads: 3, messages: 0, turnItems: 0 });
          expect(
            JSON.parse(NodeFS.readFileSync(NodePath.join(stageDir, STAGE_COMPLETE_FILE), "utf8")),
          ).toMatchObject({ engine: "0.1.14", ledger: 130, stop: result.stop });
          expect(NodeFS.readFileSync(NodePath.join(userdataDir, "settings.json"))).toEqual(
            stagedSettings,
          );
          expect(treeDigest(NodePath.join(userdataDir, "secrets"))).toMatchObject(stagedSecrets);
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
            expect(
              db
                .prepare(
                  "SELECT json_extract(payload_json, '$.settledOverride') AS s FROM orchestration_v2_projection_threads WHERE thread_id = 't-delegated'",
                )
                .get()?.s,
            ).toBe("settled");
          } finally {
            db.close();
          }
          // Every provider stock knows of stayed disabled, so none was probed.
          const caches = NodePath.join(stageDir, "caches");
          for (const name of NodeFS.readdirSync(caches).filter((file) => file.endsWith(".json")))
            expect(
              JSON.parse(NodeFS.readFileSync(NodePath.join(caches, name), "utf8")),
            ).toMatchObject({
              enabled: false,
            });
          const bootLog = NodeFS.readFileSync(NodePath.join(stageDir, "first-boot.log"), "utf8");
          // CI keeps stock's own log of each boot as evidence; it holds only the fixture's data.
          if (environment.STYAL_MOVE_TO_T3_EVIDENCE) {
            NodeFS.mkdirSync(environment.STYAL_MOVE_TO_T3_EVIDENCE, { recursive: true });
            NodeFS.writeFileSync(
              NodePath.join(
                environment.STYAL_MOVE_TO_T3_EVIDENCE,
                `first-boot-${platform}-${result.stop}.log`,
              ),
              bootLog,
            );
            NodeFS.copyFileSync(
              NodePath.join(userdataDir, "logs", "server.trace.ndjson"),
              NodePath.join(
                environment.STYAL_MOVE_TO_T3_EVIDENCE,
                `trace-${platform}-${result.stop}.ndjson`,
              ),
            );
          }
          expect(bootLog).not.toMatch(/health check/i);
          // Stock did try to run Git in the repository, for the deleted thread's checkpoints, and
          // could not: the recording git inside it stayed unused.
          expect(bootLog).toContain("checkpoint repository inspection failed");
          // Nothing was run, written, deleted or settled outside the staging folder.
          expect(NodeFS.existsSync(home.calls)).toBe(false);
          expect(outside()).toEqual(before);
        }

        // A stop that cannot be confirmed: the staging copy keeps its boot-only settings and the
        // private temporary folder, and no marker appears.
        const unconfirmed = yield* Effect.promise(() =>
          stageMoveToT3({
            styalHome: home.styalHome,
            otherStyalHomes: [],
            t3Home,
            allowSettleScripts: true,
            rehearsal: false,
            attempt: "unconfirmed",
            platform,
            log: () => {},
          }),
        );
        // Its own parent, short enough for stock's sockets, so cleanup touches no other move's.
        const ownTemp = NodeFS.mkdtempSync(
          NodePath.join(windows ? NodeOS.tmpdir() : "/tmp", "smv-"),
        );
        const lines: string[] = [];
        let engine: GuardedEngine | undefined;
        let guard: ParentGuard | undefined;
        let ended = false;
        const exit = yield* Effect.exit(
          firstBootStock({
            stageDir: unconfirmed.stageDir,
            temporaryParent: ownTemp,
            archive,
            asset,
            platform,
            environment: moverEnvironment,
            protectedValues: unconfirmed.protectedValues,
            timing: {
              ...FIRST_BOOT_TIMING,
              poll: Duration.millis(500),
              stableFor: Duration.seconds(3),
              settleAtLeast: Duration.seconds(5),
            },
            stop: (started, startedGuard) => {
              engine = started;
              guard = startedGuard;
              return Effect.fail(new MoveToT3Refusal({ detail: "stop not confirmed", report: [] }));
            },
            log: (line) => lines.push(line),
          }),
        );
        const enginePid = Number(/as process (\d+) /.exec(lines.join("\n"))?.[1]);
        const keptTemp = /temporary folder, which it may still use: (.+)$/mu.exec(
          lines.join("\n"),
        )?.[1];
        try {
          // Stock's own id, not its launcher's.
          expect(enginePid).toBe(engine?.pid);
          expect(String(exit)).toContain("could not be confirmed stopped");
          expect(NodeFS.existsSync(NodePath.join(unconfirmed.stageDir, STAGE_COMPLETE_FILE))).toBe(
            false,
          );
          const left = JSON.parse(
            NodeFS.readFileSync(NodePath.join(unconfirmed.userdataDir, "settings.json"), "utf8"),
          );
          expect(left.providerInstances["codex-work"]).toEqual({ driver: "codex", enabled: false });
          expect(NodePath.dirname(keptTemp ?? "")).toBe(ownTemp);
          expect(NodeFS.existsSync(keptTemp!)).toBe(true);
        } finally {
          // Ended through the guard it ran under, which confirms nothing is left before the
          // folders it used go.
          ended = guard !== undefined && (yield* Effect.promise(() => guard!.terminate(30_000)));
          if (ended) {
            guard!.disarm();
            NodeFS.rmSync(ownTemp, { recursive: true, force: true });
          }
        }
        expect(ended).toBe(true);
      }).pipe(
        Effect.scoped,
        Effect.provide([NodeServices.layer, FetchHttpClient.layer, NetService.layer]),
      ),
  );
});
