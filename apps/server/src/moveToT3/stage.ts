// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics globalJsonInEffect:off
// Synchronous node:sqlite and file work on a stopped home, like the reviewed kit it ports.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as Schema from "effect/Schema";

import { copyFileBytesPromise } from "../fileCopy.ts";
import { SECRET_REDACTED } from "../settingsSecrets.ts";
import { convertSnapshot, isInside, normalizeScriptIcons } from "./convert.ts";
import { MoveToT3Refusal } from "./refusal.ts";

export interface StageInput {
  /** The styal home (`~/.styal`); only read. Its ownership lock must already be held. */
  readonly styalHome: string;
  /** Other paths that are styal homes, which the staging folder must stay outside. */
  readonly otherStyalHomes: ReadonlyArray<string>;
  /** The T3 Code home (`~/.t3`); only `.styal-move/<timestamp>` is created inside it. */
  readonly t3Home: string;
  readonly allowSettleScripts: boolean;
  readonly rehearsal: boolean;
  /** Names the staging folder; unique per attempt. */
  readonly attempt: string;
  readonly platform: NodeJS.Platform;
  readonly log: (line: string) => void;
}

export interface StageResult {
  readonly stageDir: string;
  readonly userdataDir: string;
}

// Stock's sparse rewrite can drop these, so they are explicit: automatic behaviour stays off.
const STOCK_SETTINGS_TEMPLATE = {
  enableProviderUpdateChecks: false,
  continueThreadsAfterServerUpdate: false,
  keepAwakeWhileAgentsWork: false,
  projectSettingsFolded: true,
  defaultAutoPull: false,
  automaticGitFetchInterval: 0,
  backgroundActivity: { schemaVersion: 1, profile: "battery-saver", overrides: {} },
  storageCleanup: {
    worktreeAfterDays: null,
    worktreeSettledAfterDays: null,
    worktreeOnMerge: false,
    worktreeOnDelete: false,
    worktreeUnchanged: false,
    browserArtifactsAfterDays: null,
    logsAfterDays: null,
  },
  sidebarAutoSettleAfterDays: null,
  sidebarAutoSettleOnMerge: false,
  agentFeedback: { mode: "off" },
  autoResumeLimitedThreads: false,
};

const HEADLINE_COUNTS = `SELECT (SELECT count(*) FROM projection_projects) AS projects,
  (SELECT count(*) FROM orchestration_v2_projection_threads) AS threads,
  (SELECT count(*) FROM orchestration_v2_projection_messages) AS messages,
  (SELECT count(*) FROM orchestration_v2_projection_turn_items) AS turnItems`;

const isRefusal = Schema.is(MoveToT3Refusal);

type JsonRecord = Record<string, unknown>;
const record = (value: unknown): JsonRecord =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : {};
const encode = (value: string) => Buffer.from(value, "utf8").toString("base64url");

/** The kit's settings installer: instances and current project defaults on a conservative base. */
function stagedSettings(original: JsonRecord) {
  const settings: JsonRecord = structuredClone(STOCK_SETTINGS_TEMPLATE);
  if ("providerInstances" in original) settings.providerInstances = original.providerInstances;
  settings.projectSettingsFolded = true;
  settings.defaultProjectScripts = original.defaultProjectScripts ?? [];
  const scoped: Record<string, JsonRecord> = Object.create(null);
  // Folded files use the canonical per-project settings. Older files may have only the legacy map.
  if (!original.projectSettingsFolded) {
    for (const [id, scripts] of Object.entries(record(original.projectScriptOverrides)))
      if (scripts !== null) scoped[id] = { defaultProjectScripts: scripts };
  }
  for (const [id, entry] of Object.entries(record(original.projectSettingsOverrides))) {
    if (!entry || typeof entry !== "object") continue;
    for (const key of ["defaultProjectScripts", "defaultThreadEnvMode", "defaultModelSelection"]) {
      if (!Object.hasOwn(entry, key)) continue;
      scoped[id] ??= {};
      scoped[id][key] = (entry as JsonRecord)[key];
    }
  }
  settings.projectSettingsOverrides = scoped;
  const iconPaths: string[] = [];
  const normalize = (path: string, scripts: unknown) => {
    for (const index of normalizeScriptIcons(scripts)) iconPaths.push(`${path}[${index}].icon`);
  };
  normalize("defaultProjectScripts", settings.defaultProjectScripts);
  for (const [id, overrides] of Object.entries(scoped))
    if ("defaultProjectScripts" in overrides)
      normalize(
        `projectSettingsOverrides.${id}.defaultProjectScripts`,
        overrides.defaultProjectScripts,
      );
  return { settings, iconPaths };
}

/** Scripts stock would run by itself, as `resolveProjectScripts` picks them for a folded file. */
function automaticScripts(
  settings: JsonRecord,
  projects: ReadonlyArray<{ readonly id: string; readonly title: string }>,
) {
  const found: Array<{ project: string; script: string; trigger: string; path: string }> = [];
  const overrides = record(settings.projectSettingsOverrides);
  for (const project of projects) {
    const own = record(overrides[project.id]).defaultProjectScripts;
    const [path, scripts] =
      own !== undefined
        ? [`projectSettingsOverrides.${project.id}.defaultProjectScripts`, own]
        : ["defaultProjectScripts", settings.defaultProjectScripts];
    if (!Array.isArray(scripts)) continue;
    scripts.forEach((script: unknown, index) => {
      for (const trigger of ["runOnSettle", "runOnWorktreeCreate"])
        if (record(script)[trigger] === true)
          found.push({
            project: project.title,
            script: String(record(script).name),
            trigger,
            path: `${path}[${index}].${trigger}`,
          });
    });
  }
  return found;
}

/** Secret-store files the staged settings point at, named exactly as styal and stock name them. */
function secretSlots(settings: JsonRecord) {
  const slots: Array<{ file: string; path: string }> = [];
  for (const [id, value] of Object.entries(record(settings.providerInstances))) {
    const instance = record(value);
    const environment = Array.isArray(instance.environment) ? instance.environment : [];
    for (const entry of environment.map(record)) {
      if (entry.secret || !entry.sensitive || !entry.valueRedacted) continue;
      slots.push({
        file: `provider-env-${encode(id)}-${encode(String(entry.name))}.bin`,
        path: `providerInstances.${id}.environment.${String(entry.name)}`,
      });
    }
    const prefix = `provider-config-${encode(id)}-${encode(String(instance.driver))}`;
    for (const [field, fieldValue] of Object.entries(record(instance.config))) {
      if (fieldValue === SECRET_REDACTED)
        slots.push({
          file: `${prefix}-${encode(field)}.bin`,
          path: `providerInstances.${id}.config.${field}`,
        });
      for (const [host, hostValue] of Object.entries(record(fieldValue)))
        if (hostValue === SECRET_REDACTED)
          slots.push({
            file: `${prefix}-${encode(field)}-${encode(host.trim().toLowerCase())}.bin`,
            path: `providerInstances.${id}.config.${field}.${host}`,
          });
    }
  }
  return slots;
}

const fileStamp = (path: string) => {
  const info = NodeFS.lstatSync(path, { bigint: true, throwIfNoEntry: false });
  return info === undefined ? "absent" : `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}`;
};

function treeBytes(path: string): number {
  const info = NodeFS.lstatSync(path, { throwIfNoEntry: false });
  if (info === undefined) return 0;
  if (!info.isDirectory()) return info.isFile() ? info.size : 0;
  return NodeFS.readdirSync(path).reduce(
    (sum, name) => sum + treeBytes(NodePath.join(path, name)),
    0,
  );
}

/** Copies a directory by streaming each file, keeping symlinks verbatim and skipping sockets. */
async function copyTree(
  from: string,
  to: string,
  platform: NodeJS.Platform,
  skipped: string[],
  relative = "",
) {
  NodeFS.mkdirSync(to, { mode: 0o700 });
  for (const entry of NodeFS.readdirSync(from, { withFileTypes: true })) {
    const source = NodePath.join(from, entry.name);
    const target = NodePath.join(to, entry.name);
    const name = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory()) await copyTree(source, target, platform, skipped, name);
    else if (entry.isFile()) await copyFileBytesPromise(source, target, { flags: "wx" });
    else if (entry.isSymbolicLink()) {
      // Windows needs the link kind; a junction needs no symlink privilege.
      const directory = NodeFS.statSync(source, { throwIfNoEntry: false })?.isDirectory();
      NodeFS.symlinkSync(
        NodeFS.readlinkSync(source),
        target,
        platform === "win32" ? (directory ? "junction" : "file") : undefined,
      );
    } else skipped.push(name);
  }
}

const describeError = (error: unknown) => {
  if (!(error instanceof Error)) return "unknown failure";
  const { code } = error as NodeJS.ErrnoException;
  // SQLite messages name tables and columns only; filesystem messages carry paths.
  if (code === "ERR_SQLITE_ERROR") return `SQLite: ${error.message}`;
  return code ? `${error.name} ${code}` : error.name;
};

/**
 * Stages a stock T3 Code home from a stopped styal home. Writes only inside a new
 * `<t3Home>/.styal-move/<timestamp>` folder and leaves it there, converted or not.
 */
export async function stageMoveToT3(input: StageInput): Promise<StageResult> {
  const { log } = input;
  const stateDir = NodePath.join(input.styalHome, "userdata");
  const dbPath = NodePath.join(stateDir, "statev2.sqlite");
  const styalHomes = [input.styalHome, ...input.otherStyalHomes];
  const moveRoot = NodePath.join(input.t3Home, ".styal-move");
  const stageDir = NodePath.join(moveRoot, input.attempt);
  const refuse = (detail: string, report: ReadonlyArray<string> = [detail]) =>
    new MoveToT3Refusal({ detail, report });

  if (!NodeFS.statSync(dbPath, { throwIfNoEntry: false })?.isFile())
    throw refuse(`No styal database at ${dbPath}.`, ["No styal database in the styal home."]);
  if (NodeFS.existsSync(`${dbPath}-journal`))
    throw refuse(
      "styal's database has an unfinished rollback journal. Start styal once and quit it, then retry.",
    );
  if (styalHomes.some((home) => isInside(home, stageDir)))
    throw refuse(
      `The T3 Code home ${input.t3Home} is inside a styal home. Choose another with --t3-home.`,
      ["The T3 Code home is inside a styal home."],
    );

  const attachmentsDir = NodePath.join(stateDir, "attachments");
  const providersDir = NodePath.join(stateDir, "providers");
  const databaseBytes = treeBytes(dbPath) + treeBytes(`${dbPath}-wal`);
  const needed = Math.ceil(
    2.2 * databaseBytes + treeBytes(attachmentsDir) + treeBytes(providersDir),
  );
  let volume = input.t3Home;
  while (!NodeFS.existsSync(volume)) volume = NodePath.dirname(volume);
  const free = NodeFS.statfsSync(volume);
  const available = free.bavail * free.bsize;
  if (available < needed)
    throw refuse(
      `Staging needs about ${(needed / 1024 ** 3).toFixed(1)} GiB free beside ${input.t3Home}; ${(available / 1024 ** 3).toFixed(1)} GiB is free.`,
      ["Not enough free disk space for staging."],
    );

  NodeFS.mkdirSync(moveRoot, { recursive: true, mode: 0o700 });
  NodeFS.mkdirSync(stageDir, { mode: 0o700 });
  log(`Staging in ${stageDir}`);
  let step = "snapshot";
  try {
    // 3. Snapshot: the main file and its WAL, unchanged throughout the copy.
    const snapshotDir = NodePath.join(stageDir, "snapshot");
    const snapshot = NodePath.join(snapshotDir, "statev2.sqlite");
    NodeFS.mkdirSync(snapshotDir, { mode: 0o700 });
    const sources = [dbPath, `${dbPath}-wal`, `${dbPath}-journal`];
    const before = sources.map(fileStamp);
    await copyFileBytesPromise(dbPath, snapshot, { flags: "wx" });
    // A forced stop, the normal case on Windows, leaves committed rows only in the WAL.
    const withWal = (NodeFS.statSync(`${dbPath}-wal`, { throwIfNoEntry: false })?.size ?? 0) > 0;
    if (withWal) await copyFileBytesPromise(`${dbPath}-wal`, `${snapshot}-wal`, { flags: "wx" });
    if (sources.map(fileStamp).some((stamp, index) => stamp !== before[index]))
      throw refuse(
        "styal's database changed while it was copied. Quit styal, including its background service, then retry.",
      );
    step = "fold";
    {
      const db = new NodeSqlite.DatabaseSync(snapshot, { readOnly: !withWal });
      try {
        if (withWal) {
          const folded = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
          if (folded?.busy !== 0 || folded.log !== 0 || folded.checkpointed !== 0)
            throw refuse("The copied write-ahead log could not be folded into the snapshot.");
        }
        if (db.prepare("PRAGMA quick_check(1)").get()?.quick_check !== "ok")
          throw refuse(
            "The snapshot failed SQLite's quick check. styal's database may be damaged.",
          );
      } finally {
        db.close();
      }
    }
    if ((NodeFS.statSync(`${snapshot}-wal`, { throwIfNoEntry: false })?.size ?? 0) > 0)
      throw refuse("The snapshot still has a write-ahead log after folding.");
    log(`Snapshot taken${withWal ? ", including its write-ahead log" : ""}.`);

    // Decide what carries before converting, so a refusal here costs no second copy.
    step = "settings";
    const settingsPath = NodePath.join(stateDir, "settings.json");
    let original: JsonRecord = {};
    if (NodeFS.existsSync(settingsPath)) {
      try {
        original = record(JSON.parse(NodeFS.readFileSync(settingsPath, "utf8")));
      } catch {
        throw refuse("styal's settings.json is not valid JSON.");
      }
    }
    const { settings, iconPaths } = stagedSettings(original);
    const projects = (() => {
      const db = new NodeSqlite.DatabaseSync(snapshot, { readOnly: true });
      try {
        return db
          .prepare("SELECT project_id, title FROM projection_projects WHERE deleted_at IS NULL")
          .all()
          .map((row) => ({ id: String(row.project_id), title: String(row.title) }));
      } finally {
        db.close();
      }
    })();
    const automatic = automaticScripts(settings, projects);
    const settle = automatic.filter((entry) => entry.trigger === "runOnSettle");
    if (settle.length > 0 && !input.allowSettleScripts)
      throw refuse(
        "T3 Code runs these scripts by itself when it settles finished threads on its first start:\n" +
          settle.map((entry) => `  ${entry.project}: ${entry.script}`).join("\n") +
          "\nReview them, then rerun with --allow-settle-scripts.",
        settle.map((entry) => `Unconfirmed settle script at ${entry.path}`),
      );
    const secretsDir = NodePath.join(stateDir, "secrets");
    const slots = secretSlots(settings);
    const missing = slots.filter(
      (slot) =>
        !NodeFS.statSync(NodePath.join(secretsDir, slot.file), { throwIfNoEntry: false })?.size,
    );
    if (missing.length > 0)
      throw refuse(
        "Missing protected values for:\n" +
          missing.map((slot) => `  ${slot.path}`).join("\n") +
          "\nSet them again on the named provider instances in styal settings, quit styal, then retry.",
        missing.map((slot) => `Missing protected value at ${slot.path}`),
      );

    // 4. Convert.
    step = "convert";
    const userdataDir = NodePath.join(stageDir, "userdata");
    NodeFS.mkdirSync(userdataDir, { mode: 0o700 });
    const staged = NodePath.join(userdataDir, "statev2.sqlite");
    const changes = await convertSnapshot({
      source: snapshot,
      destination: staged,
      schedulesPath: NodePath.join(stageDir, "schedules-before-stock.json"),
      styalHomes,
      rehearsal: input.rehearsal,
    });
    for (const line of changes) log(`  ${line}`);
    const counts = [snapshot, staged].map((path) => {
      // Read-write on the staged copy so closing removes the WAL and index files a reader leaves.
      const db = new NodeSqlite.DatabaseSync(path, { readOnly: path === snapshot });
      try {
        return JSON.stringify(db.prepare(HEADLINE_COUNTS).get());
      } finally {
        db.close();
      }
    });
    if (counts[0] !== counts[1])
      throw refuse("The staged database lost projects, threads, messages or turn items.");
    log(`Converted: ${counts[1]}`);

    // 5. Carry.
    step = "attachments";
    const skipped: string[] = [];
    if (NodeFS.existsSync(attachmentsDir))
      await copyTree(
        attachmentsDir,
        NodePath.join(userdataDir, "attachments"),
        input.platform,
        skipped,
      );
    step = "providers";
    if (NodeFS.existsSync(providersDir))
      await copyTree(
        providersDir,
        NodePath.join(userdataDir, "providers"),
        input.platform,
        skipped,
      );
    for (const name of skipped) log(`  Skipped ${name}: not a file, folder or link.`);
    step = "settings";
    NodeFS.writeFileSync(
      NodePath.join(userdataDir, "settings.json"),
      JSON.stringify(settings, null, 2) + "\n",
      { flag: "wx", mode: 0o600 },
    );
    for (const path of iconPaths) log(`  Settings script icon → play: ${path}`);
    for (const entry of automatic)
      log(`  Automatic script ${entry.trigger}: ${entry.project}: ${entry.script}`);
    for (const [id, value] of Object.entries(record(settings.providerInstances))) {
      const instance = record(value);
      log(
        `  Provider instance ${id} (${String(instance.driver)})${instance.enabled === false ? ", disabled" : ""}`,
      );
      const environment = Array.isArray(instance.environment) ? instance.environment : [];
      if (environment.some((entry) => typeof record(entry).value === "object"))
        log(
          `    ${id} uses an external secret reference. Configure its secret provider in T3 Code.`,
        );
      if (instance.driver === "grok") log(`    ${id} uses the retired Grok driver.`);
    }
    step = "secrets";
    if (slots.length > 0) {
      const target = NodePath.join(userdataDir, "secrets");
      NodeFS.mkdirSync(target, { mode: 0o700 });
      for (const slot of slots) {
        const file = NodePath.join(target, slot.file);
        await copyFileBytesPromise(NodePath.join(secretsDir, slot.file), file, { flags: "wx" });
        NodeFS.chmodSync(file, 0o600);
      }
    }
    log(`Carried attachments, provider folders, settings and ${slots.length} protected values.`);
    return { stageDir, userdataDir };
  } catch (error) {
    const lines = isRefusal(error) ? error.report : [`Failed: ${describeError(error)}`];
    NodeFS.writeFileSync(
      NodePath.join(stageDir, "move-report.txt"),
      [`styal move-to-t3 --stage-only stopped at step: ${step}`, ...lines].join("\n") + "\n",
      { flag: "wx", mode: 0o600 },
    );
    throw error;
  }
}
