// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics globalJsonInEffect:off
// Synchronous node:sqlite and file work on a stopped home, like the reviewed kit it ports.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { isSecretReference } from "@t3tools/contracts";
import { getPhysicalFileSystem } from "@t3tools/shared/physicalFileSystemNode";
import * as Schema from "effect/Schema";

import { copyFileBytesPromise } from "../fileCopy.ts";
import {
  recordedMigrations,
  BUILD_MIGRATION_HEAD,
  BUILD_FORK_MIGRATION_HEAD,
} from "../persistence/databaseMigrationHead.ts";
import { forkMigrationManifest } from "../persistence/ForkMigrations.ts";
import { migrationManifest } from "../persistence/Migrations.ts";
import { SECRET_REDACTED } from "../settingsSecrets.ts";
import { UNIMPORTED_THREADS, convertSnapshot, isInside, normalizeScriptIcons } from "./convert.ts";
import { historySource, includeHistory, historyRefusal } from "./includeHistory.ts";
import { MoveToT3Refusal } from "./refusal.ts";

export interface StageInput {
  readonly historyToken?: string;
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
  readonly protectedValues: number;
}

// Stock's sparse rewrite can drop these, so they are explicit: automatic behaviour stays off.
// The preview tunnel is stock's alone; styal never exposed loopback ports to clients.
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
  enablePreviewTunnel: false,
};

// What agents and other machines may do, and where agents edit. Each key, its schema and its default are the same in
// styal and stock v0.1.14, so carrying the person's value keeps every restriction they set.
const CARRIED_SETTINGS = [
  "defaultRuntimeMode",
  "defaultThreadEnvMode",
  "enableAgentBrowserAccess",
  "enableAgentDeviceAccess",
  "enableDeviceSupport",
  "guestSharingEnabled",
  "linkedEnvironmentsEnabled",
  "secretProviders",
];
const CARRIED_PROJECT_SETTINGS = [
  "defaultProjectScripts",
  "defaultThreadEnvMode",
  "defaultModelSelection",
  "defaultRuntimeMode",
  "enableAgentBrowserAccess",
  "enableAgentDeviceAccess",
  "providerInstances",
];

// Each later pass of styal's old-history import records its own completion.
const HISTORY_PASSES = [
  "legacy-activity-references",
  "legacy-plans-reasoning-imported",
  "legacy-tool-items-rederived",
];
const HISTORY_FENCES = ["legacy-plans-reasoning-fence-pending", "legacy-tool-items-fence-pending"];

const HEADLINE_COUNTS = `SELECT (SELECT count(*) FROM projection_projects) AS projects,
  (SELECT count(*) FROM orchestration_v2_projection_threads) AS threads,
  (SELECT count(*) FROM orchestration_v2_projection_messages) AS messages,
  (SELECT count(*) FROM orchestration_v2_projection_turn_items) AS turnItems`;

const isRefusal = Schema.is(MoveToT3Refusal);

type JsonRecord = Record<string, unknown>;
const isRecord = (value: unknown): value is JsonRecord =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const record = (value: unknown): JsonRecord => (isRecord(value) ? value : {});
const encode = (value: string) => Buffer.from(value, "utf8").toString("base64url");

const refuse = (detail: string, report: ReadonlyArray<string> = [detail]) =>
  new MoveToT3Refusal({ detail, report });

const linkedData = (path: string) =>
  refuse(
    `Couldn’t safely include T3 conversations because of this symbolic link.\n${path}\nRetry and choose Skip to keep the histories separate.`,
    ["Cannot include T3 conversations with linked data."],
  );

/** The kit's settings installer plus every restriction: a conservative base and what was set. */
function stagedSettings(original: JsonRecord) {
  const settings: JsonRecord = structuredClone(STOCK_SETTINGS_TEMPLATE);
  if ("providerInstances" in original) settings.providerInstances = original.providerInstances;
  for (const key of CARRIED_SETTINGS) if (key in original) settings[key] = original[key];
  const notes: string[] = [];
  // Stock has no partial access for linked machines; off is the closest to a limited setting.
  if (
    settings.linkedEnvironmentsEnabled === true &&
    (original.incomingMachineAccess === "view-only" || original.incomingMachineAccess === "nothing")
  ) {
    settings.linkedEnvironmentsEnabled = false;
    notes.push("Linked machines are off: T3 Code cannot limit what they may do.");
  }
  settings.defaultProjectScripts = original.defaultProjectScripts ?? [];
  const scoped: Record<string, JsonRecord> = Object.create(null);
  for (const [id, entry] of Object.entries(record(original.projectSettingsOverrides))) {
    for (const key of CARRIED_PROJECT_SETTINGS) {
      if (!Object.hasOwn(record(entry), key)) continue;
      scoped[id] ??= {};
      scoped[id][key] = record(entry)[key];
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
  return { settings, iconPaths, notes };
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

/**
 * Walks the carried provider instances. `named` is for the terminal; `indexed` is for the shared
 * report, since instance ids, variable names and host keys are typed by the person.
 */
function eachInstance(
  settings: JsonRecord,
  visit: (id: string, instance: JsonRecord, index: number) => void,
) {
  Object.entries(record(settings.providerInstances)).forEach(([id, value], index) =>
    visit(id, record(value), index),
  );
}

/** Secret-store files the staged settings point at, named exactly as styal and stock name them. */
function secretSlots(settings: JsonRecord) {
  const slots = new Map<string, { named: string; indexed: string }>();
  eachInstance(settings, (id, instance, i) => {
    const environment = Array.isArray(instance.environment) ? instance.environment : [];
    environment.map(record).forEach((entry, j) => {
      if (entry.secret || !entry.sensitive || !entry.valueRedacted) return;
      slots.set(`provider-env-${encode(id)}-${encode(String(entry.name))}.bin`, {
        named: `providerInstances.${id}.environment.${String(entry.name)}`,
        indexed: `providerInstances[${i}].environment[${j}]`,
      });
    });
    const prefix = `provider-config-${encode(id)}-${encode(String(instance.driver))}`;
    for (const [field, fieldValue] of Object.entries(record(instance.config))) {
      if (fieldValue === SECRET_REDACTED)
        slots.set(`${prefix}-${encode(field)}.bin`, {
          named: `providerInstances.${id}.config.${field}`,
          indexed: `providerInstances[${i}].config.${field}`,
        });
      Object.entries(record(fieldValue)).forEach(([host, hostValue], k) => {
        if (hostValue === SECRET_REDACTED)
          slots.set(`${prefix}-${encode(field)}-${encode(host.trim().toLowerCase())}.bin`, {
            named: `providerInstances.${id}.config.${field}.${host}`,
            indexed: `providerInstances[${i}].config.${field}[${k}]`,
          });
      });
    }
  });
  return slots;
}

/** Provider settings that read a secret through a secret provider rather than the store. */
function secretReferences(settings: JsonRecord) {
  const found: Array<{ named: string; indexed: string }> = [];
  eachInstance(settings, (id, instance, i) => {
    const environment = Array.isArray(instance.environment) ? instance.environment : [];
    environment.map(record).forEach((entry, j) => {
      if (entry.secret !== undefined || typeof entry.value === "object")
        found.push({
          named: `providerInstances.${id}.environment.${String(entry.name)}`,
          indexed: `providerInstances[${i}].environment[${j}]`,
        });
    });
    for (const [field, value] of Object.entries(record(instance.config)))
      if (isSecretReference(value) || Object.values(record(value)).some(isSecretReference))
        found.push({
          named: `providerInstances.${id}.config.${field}`,
          indexed: `providerInstances[${i}].config.${field}`,
        });
  });
  return found;
}

/** Provider settings holding a path into a styal home, which cleanup would later delete. */
function pathsIntoStyal(settings: JsonRecord, homes: ReadonlyArray<string>) {
  const found: Array<{ named: string; indexed: string }> = [];
  const walk = (value: unknown, named: string, indexed: string) => {
    if (typeof value === "string") {
      const path = value.startsWith("~/") ? NodePath.join(NodeOS.homedir(), value.slice(2)) : value;
      if (NodePath.isAbsolute(path) && homes.some((home) => isInside(home, path)))
        found.push({ named, indexed });
    } else if (Array.isArray(value)) {
      value.forEach((item, k) => walk(item, `${named}[${k}]`, `${indexed}[${k}]`));
    } else if (isRecord(value)) {
      for (const [key, item] of Object.entries(value))
        walk(item, `${named}.${key}`, `${indexed}.${key}`);
    }
  };
  eachInstance(settings, (id, instance, i) => {
    walk(instance.config, `providerInstances.${id}.config`, `providerInstances[${i}].config`);
    walk(
      instance.environment,
      `providerInstances.${id}.environment`,
      `providerInstances[${i}].environment`,
    );
  });
  return found;
}

// A first project can exist before the next startup sets projectSettingsFolded.
function hasLegacyProjectDefaults(db: NodeSqlite.DatabaseSync) {
  return !!db
    .prepare(`SELECT 1 FROM projection_projects
    WHERE deleted_at IS NULL AND (
      default_model_selection_json != 'null' OR default_thread_env_mode IN ('local', 'worktree')
      OR auto_pull = 1 OR scripts_json NOT IN ('', '[]')
    ) LIMIT 1`)
    .get();
}

function needsSettingsFold(original: JsonRecord, hasDefaults: boolean) {
  const legacyMaps = [
    "projectScriptOverrides",
    "projectAutoPullOverrides",
    "projectAgentBrowserAccessOverrides",
  ];
  return (
    !original.projectSettingsFolded &&
    (hasDefaults || legacyMaps.some((key) => Object.keys(record(original[key])).length > 0))
  );
}

export function desktopHistory(stateDir: string) {
  try {
    using db = new NodeSqlite.DatabaseSync(NodePath.join(stateDir, "statev2.sqlite"), {
      readOnly: true,
    });
    const row = db
      .prepare(`
      WITH projects AS (SELECT project_id FROM projection_projects WHERE deleted_at IS NULL),
      threads AS (
        SELECT thread_id, payload_json FROM orchestration_v2_projection_threads JOIN projects USING(project_id)
        WHERE deleted_at IS NULL
      )
      SELECT (SELECT count(*) FROM projects) AS projects,
             (SELECT count(*) FROM threads
              WHERE json_extract(payload_json, '$.lineage.relationshipToParent') IS NOT 'subagent'
                AND json_extract(payload_json, '$.lineage.sideChat') IS NOT 1
                AND json_extract(payload_json, '$.delegatedFrom') IS NULL) AS threads,
             EXISTS(SELECT 1 FROM threads
                    WHERE json_extract(payload_json, '$.historyOrigin') = 'v1_import'
                       OR json_extract(payload_json, '$.forkHistoryMaterialized') = 1) AS legacy,
             count(*) AS turns, min(m.created_at) AS first
      FROM orchestration_v2_projection_runs r
      JOIN threads USING(thread_id)
      JOIN orchestration_v2_projection_messages m
        ON m.message_id = json_extract(r.payload_json, '$.userMessageId')
       AND m.thread_id = r.thread_id AND m.run_id = r.run_id
      WHERE m.role = 'user'
        AND json_extract(m.payload_json, '$.createdBy') = 'user'
        AND json_extract(m.payload_json, '$.creationSource') IN ('web','mobile')
        AND json_extract(m.payload_json, '$.context.guest') IS NULL
        AND json_extract(m.payload_json, '$.scheduledTaskId') IS NULL
        AND (r.status = 'completed' OR json_extract(r.payload_json, '$.startedAt') IS NOT NULL)
        AND json_extract(m.payload_json, '$.idleCompaction') IS NULL
        AND json_extract(r.payload_json, '$.restartContinuationOfRunId') IS NULL
        AND json_extract(r.payload_json, '$.usageLimitContinuationOfRunId') IS NULL
    `)
      .get();
    if (!row?.threads) return undefined;
    // Imported messages without runs cannot establish the first personal turn.
    if (row.legacy) return { ...row, first: null };
    return row.turns ? row : undefined;
  } catch {
    // Optional history must never change readiness.
    return undefined;
  }
}

// The desktop checks before downloading the engine or stopping a service. Staging still checks its snapshot.
export function desktopMoveReadiness(stateDir: string) {
  const file = NodePath.join(stateDir, "statev2.sqlite");
  const recorded = recordedMigrations(file);
  if (!recorded) return "unavailable";
  if (
    (recorded.upstream.at(-1)?.id ?? 0) < BUILD_MIGRATION_HEAD ||
    (recorded.fork.at(-1)?.id ?? 0) < BUILD_FORK_MIGRATION_HEAD
  )
    return "upgrade";
  const db = new NodeSqlite.DatabaseSync(file, { readOnly: true });
  try {
    if (
      unfinishedHistory(db).length ||
      db.prepare(UNIMPORTED_THREADS + " LIMIT 1").get() ||
      db
        .prepare(
          "SELECT 1 FROM orchestration_v2_legacy_imports WHERE transcript_imported_at IS NULL LIMIT 1",
        )
        .get()
    )
      return "upgrade";
    const settingsPath = NodePath.join(stateDir, "settings.json");
    const settings: unknown = NodeFS.existsSync(settingsPath)
      ? JSON.parse(NodeFS.readFileSync(settingsPath, "utf8"))
      : {};
    const hasProjects = !!db
      .prepare("SELECT 1 FROM projection_projects WHERE deleted_at IS NULL LIMIT 1")
      .get();
    if (isRecord(settings) && needsSettingsFold(settings, hasLegacyProjectDefaults(db)))
      return "upgrade";
    return hasProjects ? "ready" : "empty";
  } finally {
    db.close();
  }
}

function unfinishedHistory(db: NodeSqlite.DatabaseSync) {
  const markers = new Set(
    db
      .prepare("SELECT projection_name FROM orchestration_v2_projection_metadata")
      .all()
      .map((row) => String(row.projection_name)),
  );
  return [
    ...HISTORY_PASSES.filter((name) => !markers.has(name)),
    ...HISTORY_FENCES.filter((name) => markers.has(name)),
  ];
}

function historyAndLedgerProblems(db: NodeSqlite.DatabaseSync) {
  const unfinished = unfinishedHistory(db);
  // Every id must be recorded. Names are checked where styal's own runner checks them: upstream
  // ids from 55, where its V2 schema starts, and every fork id; older upstream names only warn.
  const ledgers = [
    ["effect_sql_migrations", migrationManifest.filter(([id]) => id <= 86), 55],
    ["yngatech_sql_migrations", forkMigrationManifest.filter(([id]) => id <= 16), 1],
  ] as const;
  const unrecorded: string[] = [];
  const misnamed: string[] = [];
  for (const [table, manifest, firstNamed] of ledgers) {
    const recorded = new Map(
      db
        .prepare(`SELECT migration_id, name FROM ${table}`)
        .all()
        .map((row) => [Number(row.migration_id), String(row.name)]),
    );
    const expected = new Map<number, string>(manifest);
    const ids = [...new Set([...recorded.keys(), ...expected.keys()])].toSorted((a, b) => a - b);
    const absent = ids.filter((id) => !recorded.has(id) || !expected.has(id));
    const renamed = ids.filter(
      (id) =>
        id >= firstNamed &&
        recorded.has(id) &&
        expected.has(id) &&
        recorded.get(id) !== expected.get(id),
    );
    if (absent.length > 0) unrecorded.push(`${table} at ids ${absent.join(", ")}`);
    if (renamed.length > 0) misnamed.push(`${table} at ids ${renamed.join(", ")}`);
  }
  return { unfinished, unrecorded, misnamed };
}

const fileStamp = (path: string) => {
  const info = NodeFS.lstatSync(path, { bigint: true, throwIfNoEntry: false });
  return info === undefined
    ? undefined
    : {
        size: info.size,
        stamp: `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`,
      };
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

/**
 * Copies a directory by streaming each file and keeping its times. Links keep their target text,
 * so a relative link still resolves after the folder moves; sockets and the like are skipped.
 */
async function copyTree(
  from: string,
  to: string,
  input: StageInput,
  refuseLinks: boolean,
  skipped: string[],
  onFile: () => void,
  relative = "",
) {
  NodeFS.mkdirSync(to, { mode: 0o700 });
  for (const entry of NodeFS.readdirSync(from, { withFileTypes: true })) {
    const source = NodePath.join(from, entry.name);
    const target = NodePath.join(to, entry.name);
    const name = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory())
      await copyTree(source, target, input, refuseLinks, skipped, onFile, name);
    else if (entry.isFile()) {
      await copyFileBytesPromise(source, target, { flags: "wx" });
      const { atime, mtime } = NodeFS.statSync(source);
      NodeFS.utimesSync(target, atime, mtime);
      onFile();
    } else if (entry.isSymbolicLink()) {
      if (refuseLinks) throw linkedData(source);
      const link = NodeFS.readlinkSync(source);
      // Windows needs the link's kind. A junction needs no privilege but only holds absolute targets.
      const directory = NodeFS.statSync(source, { throwIfNoEntry: false })?.isDirectory();
      const kind =
        input.platform !== "win32"
          ? undefined
          : !directory
            ? "file"
            : NodePath.isAbsolute(link)
              ? "junction"
              : "dir";
      NodeFS.symlinkSync(link, target, kind);
    } else skipped.push(name);
  }
}

const describeError = (error: unknown) => {
  if (!(error instanceof Error)) return "unknown failure";
  const { code } = error as NodeJS.ErrnoException;
  if (code === "ERR_SQLITE_ERROR") {
    // Only messages naming a schema object are known to hold no stored values.
    return /^no such (table|index|column): [\w.]+$/.test(error.message)
      ? `SQLite: ${error.message}`
      : `SQLite error ${String((error as { errstr?: unknown }).errstr ?? "")}`;
  }
  return code ? `${error.name} ${code}` : error.name;
};

const directoryId = (path: string) => {
  const info = NodeFS.lstatSync(path, { bigint: true });
  if (!info.isDirectory()) throw refuse("The staging folder changed during the move.");
  return `${info.dev}:${info.ino}:${info.birthtimeNs}`;
};

/** Stages a stock T3 Code home from a stopped styal home in a new folder per attempt. */
export async function stageMoveToT3(input: StageInput): Promise<StageResult> {
  const { log } = input;
  const stateDir = NodePath.join(input.styalHome, "userdata");
  const linkedDb = NodePath.join(stateDir, "statev2.sqlite");
  const attachmentsDir = NodePath.join(stateDir, "attachments");
  const providersDir = NodePath.join(stateDir, "providers");
  const settingsPath = NodePath.join(stateDir, "settings.json");
  const styalHomes = [input.styalHome, stateDir, ...input.otherStyalHomes];
  const moveRoot = NodePath.join(input.t3Home, ".styal-move");
  const stageDir = NodePath.join(moveRoot, input.attempt);

  if (!NodeFS.statSync(linkedDb, { throwIfNoEntry: false })?.isFile())
    throw refuse(`No styal database at ${linkedDb}.`, ["No styal database in the styal home."]);
  // SQLite on Unix keeps the WAL and journal beside the real file of a linked database; on
  // Windows they stay beside the name it opened. Look beside both.
  const dbPath = NodeFS.realpathSync.native(linkedDb);
  const fileLink = NodeFS.lstatSync(linkedDb).isSymbolicLink();
  const names = [...new Set([dbPath, linkedDb])];
  const sidecars = names.flatMap((name) => [
    {
      path: `${name}-wal`,
      label:
        fileLink && name !== linkedDb
          ? "The write-ahead log beside the linked database"
          : "statev2.sqlite-wal",
    },
    {
      path: `${name}-journal`,
      label:
        fileLink && name !== linkedDb
          ? "The rollback journal beside the linked database"
          : "statev2.sqlite-journal",
    },
  ]);
  const sources = [
    { path: dbPath, label: "statev2.sqlite" },
    ...sidecars,
    { path: settingsPath, label: "settings.json" },
  ];
  const before = new Map(sources.map(({ path }) => [path, fileStamp(path)]));
  if (input.historyToken) {
    for (const file of [stateDir, linkedDb, settingsPath, attachmentsDir, moveRoot]) {
      if (NodeFS.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink())
        throw linkedData(file);
    }
  }
  if (
    sidecars.some(
      ({ path }) => NodeFS.lstatSync(path, { throwIfNoEntry: false })?.isFile() === false,
    )
  )
    throw refuse("A file beside styal's database is not a regular file.");
  if (names.some((name) => before.get(`${name}-journal`) || NodeFS.existsSync(`${name}-journal`)))
    throw refuse(
      "styal's database has an unfinished rollback journal. Start styal once and quit it, then retry.",
    );
  const [walPath, otherWal] = names
    .map((name) => name + "-wal")
    .filter((file) => before.get(file)?.size);
  // A directory alias exposes the same WAL twice. Keep watching both paths in case either changes.
  if (
    walPath &&
    otherWal &&
    (fileLink || before.get(walPath)?.stamp !== before.get(otherWal)?.stamp)
  )
    throw refuse("styal's database has a write-ahead log beside both its link and its target.");
  if ([...styalHomes, attachmentsDir, providersDir].some((root) => isInside(root, stageDir)))
    throw refuse(
      `The T3 Code home ${input.t3Home} is inside styal's data. Choose another with --t3-home.`,
      ["The T3 Code home is inside styal's data."],
    );

  log("Checking available space for the copy.");
  const carried = [attachmentsDir, providersDir].map((path) =>
    NodeFS.existsSync(path) ? NodeFS.realpathSync.native(path) : undefined,
  );
  const databaseBytes = treeBytes(dbPath) + (walPath ? treeBytes(walPath) : 0);
  const historyDir = NodePath.join(input.t3Home, "userdata");
  const needed = Math.ceil(
    2 * databaseBytes +
      (input.historyToken
        ? 4 * (historySource(historyDir)?.bytes ?? 0) +
          treeBytes(NodePath.join(historyDir, "attachments"))
        : 0) +
      // The conversion's own write-ahead log.
      Math.max(1024 ** 3, 0.2 * databaseBytes) +
      carried.reduce((sum, path) => sum + (path ? treeBytes(path) : 0), 0),
  );
  let volume = moveRoot;
  while (!NodeFS.existsSync(volume)) {
    const parent = NodePath.dirname(volume);
    if (parent === volume)
      throw refuse(`The drive for ${input.t3Home} is not available.`, [
        "The T3 Code home's drive is not available.",
      ]);
    volume = parent;
  }
  const free = NodeFS.statfsSync(NodeFS.realpathSync.native(volume));
  const available = free.bavail * free.bsize;
  if (available < needed)
    throw refuse(
      `Staging needs about ${(needed / 1024 ** 3).toFixed(1)} GiB free beside ${input.t3Home}; ${(available / 1024 ** 3).toFixed(1)} GiB is free.`,
      ["Not enough free disk space for staging."],
    );

  NodeFS.mkdirSync(moveRoot, { recursive: true, mode: 0o700 });
  NodeFS.mkdirSync(stageDir, { mode: 0o700 });
  const stageId = directoryId(stageDir);
  const copies = new Map<string, string>();
  const makeCopyDir = (name: string) => {
    const dir = NodePath.join(stageDir, name);
    NodeFS.mkdirSync(dir, { mode: 0o700 });
    copies.set(dir, directoryId(dir));
    return dir;
  };
  log(`Staging in ${stageDir}`);
  let step = "snapshot";
  try {
    // The main file and its WAL, unchanged throughout the copy and until staging ends.
    const snapshotDir = makeCopyDir("snapshot");
    const snapshot = NodePath.join(snapshotDir, "statev2.sqlite");

    const checkSources = () => {
      const changes = new Set<string>();
      for (const { path, label } of sources) {
        const original = before.get(path);
        const current = fileStamp(path);
        if (current?.stamp !== original?.stamp) {
          const action = !original ? "appeared" : !current ? "disappeared" : "changed";
          changes.add(`${label} ${action}.`);
        }
      }
      if (changes.size)
        throw refuse(
          [
            "styal's data changed while it was copied.",
            ...changes,
            "Close any other copies of styal and tools using its data, then retry.",
          ].join("\n"),
        );
    };
    log("Copying styal’s database.");
    await copyFileBytesPromise(dbPath, snapshot, { flags: "wx" });
    NodeFS.chmodSync(snapshot, 0o600);
    // A forced stop, the normal case on Windows, leaves committed rows only in the WAL.
    const withWal = walPath !== undefined;
    if (withWal) {
      await copyFileBytesPromise(walPath, `${snapshot}-wal`, { flags: "wx" });
      NodeFS.chmodSync(`${snapshot}-wal`, 0o600);
    }
    checkSources();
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

    // Everything decided before converting, so a refusal here costs no second copy.
    step = "history";
    const { projects, hasDefaults, unfinished, unrecorded, misnamed } = (() => {
      const db = new NodeSqlite.DatabaseSync(snapshot, { readOnly: true });
      try {
        return {
          hasDefaults: hasLegacyProjectDefaults(db),
          projects: db
            .prepare("SELECT project_id, title FROM projection_projects WHERE deleted_at IS NULL")
            .all()
            .map((row) => ({ id: String(row.project_id), title: String(row.title) })),
          ...historyAndLedgerProblems(db),
        };
      } finally {
        db.close();
      }
    })();
    if (unrecorded.length > 0)
      throw refuse(
        `styal's migration history does not match this release (${unrecorded.join("; ")}). Update styal, start it once, quit it, then retry.`,
        unrecorded.map((entry) => `Migration ledger ${entry}`),
      );
    if (misnamed.length > 0)
      throw refuse(
        `styal's migration history was written by a different build (${misnamed.join("; ")}), so this database cannot be moved. Keep using styal and send move-report.txt to whoever is helping you move.`,
        misnamed.map((entry) => `Migration ledger names ${entry}`),
      );
    if (unfinished.length > 0)
      throw refuse(
        "styal has not finished updating old history. Start styal, leave it running until old threads open normally, quit it, then retry.",
        unfinished.map((name) => `Unfinished history pass: ${name}`),
      );

    step = "settings";
    let original: JsonRecord = {};
    if (NodeFS.existsSync(settingsPath)) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(NodeFS.readFileSync(settingsPath, "utf8"));
      } catch {
        throw refuse("styal's settings.json is not valid JSON.");
      }
      const shapes = ["providerInstances", "projectSettingsOverrides"];
      if (!isRecord(parsed) || shapes.some((key) => key in parsed && !isRecord(parsed[key])))
        throw refuse("styal's settings.json does not have the shape styal writes.");
      original = parsed;
    }
    if (needsSettingsFold(original, hasDefaults))
      throw refuse(
        "styal has not yet moved project defaults into its settings. Start styal once and quit it, then retry.",
      );
    const { settings, iconPaths, notes } = stagedSettings(original);
    const automatic = automaticScripts(settings, projects);
    const settle = automatic.filter((entry) => entry.trigger === "runOnSettle");
    if (settle.length > 0 && !input.allowSettleScripts)
      throw refuse(
        "T3 Code runs these scripts by itself when it settles finished threads on its first start:\n" +
          settle.map((entry) => `  ${entry.project}: ${entry.script}`).join("\n") +
          "\nIn styal, open Settings → Projects and select each listed project. Under Actions, edit the action and turn off “Run in the thread's worktree when the thread settles”. Save and reopen styal to move.",
        settle.map((entry) => `Unconfirmed settle script at ${entry.path}`),
      );
    const intoStyal = pathsIntoStyal(settings, styalHomes);
    if (intoStyal.length > 0)
      throw refuse(
        "These provider settings point inside styal's data, which is deleted when styal is cleaned up:\n" +
          intoStyal.map((entry) => `  ${entry.named}`).join("\n") +
          "\nPoint them somewhere outside styal's folder in styal settings, quit styal, then retry.",
        intoStyal.map((entry) => `Provider path inside styal's data at ${entry.indexed}`),
      );
    const secretsDir = NodePath.join(stateDir, "secrets");
    const slots = secretSlots(settings);
    const missing = [...slots].filter(([file]) => {
      const info = NodeFS.lstatSync(NodePath.join(secretsDir, file), { throwIfNoEntry: false });
      return !info?.isFile() || info.size === 0;
    });
    if (missing.length > 0)
      throw refuse(
        "Missing protected values for:\n" +
          missing.map(([, slot]) => `  ${slot.named}`).join("\n") +
          "\nSet them again on the named provider instances in styal settings, quit styal, then retry.",
        missing.map(([, slot]) => `Missing protected value at ${slot.indexed}`),
      );

    const userdataDir = makeCopyDir("userdata");
    const skipped: string[] = [];
    for (const [stepName, source] of [
      ["attachments", carried[0]],
      ["providers", carried[1]],
    ] as const) {
      step = stepName;
      if (source) {
        log(`Copying ${stepName}.`);
        let copied = 0;
        // Including T3 conversations writes into the attachments copy; a link there could redirect it.
        const refuseLinks = Boolean(input.historyToken) && stepName === "attachments";
        await copyTree(
          source,
          NodePath.join(userdataDir, stepName),
          input,
          refuseLinks,
          skipped,
          () => {
            copied++;
            if (copied % 500 === 0) log(`Copying ${stepName} · ${copied} files copied.`);
          },
        );
      }
    }
    for (const name of skipped) log(`  Skipped ${name}: not a file, folder or link.`);
    if (input.historyToken) {
      step = "including T3 history";
      log("Including selected T3 conversations.");
      try {
        const fresh = await includeHistory(snapshot, input.t3Home, input.historyToken, userdataDir);
        const overrides = record(settings.projectSettingsOverrides);
        for (const id of fresh) {
          if (Object.hasOwn(overrides, id)) throw historyRefusal();
          overrides[id] = { defaultProjectScripts: [] };
        }
      } catch (cause) {
        throw historyRefusal(cause);
      }
    }
    step = "convert";
    log("Converting projects and threads.");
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

    step = "settings";
    NodeFS.writeFileSync(
      NodePath.join(userdataDir, "settings.json"),
      JSON.stringify(settings, null, 2) + "\n",
      { flag: "wx", mode: 0o600 },
    );
    for (const path of iconPaths) log(`  Settings script icon → play: ${path}`);
    for (const entry of automatic)
      log(`  Automatic script ${entry.trigger}: ${entry.project}: ${entry.script}`);
    for (const note of notes) log(`  ${note}`);
    eachInstance(settings, (id, instance) => {
      log(
        `  Provider instance ${id} (${String(instance.driver)})${instance.enabled === false ? ", disabled" : ""}`,
      );
      if (instance.driver === "grok") log(`    ${id} uses the retired Grok driver.`);
    });
    for (const reference of secretReferences(settings))
      log(`  ${reference.named} reads a secret provider; sign in to it on this machine.`);
    step = "secrets";
    if (slots.size > 0) {
      const target = NodePath.join(userdataDir, "secrets");
      NodeFS.mkdirSync(target, { mode: 0o700 });
      for (const file of slots.keys()) {
        await copyFileBytesPromise(NodePath.join(secretsDir, file), NodePath.join(target, file), {
          flags: "wx",
        });
        NodeFS.chmodSync(NodePath.join(target, file), 0o600);
      }
    }
    step = "stock-shape";
    const { checkStockHome } = await import("./gate.ts");
    checkStockHome(userdataDir, (table, rows, skipped) => {
      const note = skipped ? ` (${skipped} skipped with unknown event types)` : "";
      log(`Checking ${table}: ${rows} ${rows === 1 ? "row" : "rows"}${note}`);
    });
    // A writer that ignores styal's lock would have changed these while they were carried.
    step = "recheck";
    checkSources();
    log(`Carried attachments, provider folders, settings and ${slots.size} protected values.`);
    return { stageDir, userdataDir, protectedValues: slots.size };
  } catch (error) {
    // Only this attempt's private copies, before first boot can open them or Undo can reuse them.
    let incomplete = false;
    for (const [dir, id] of copies) {
      try {
        if (directoryId(stageDir) === stageId && directoryId(dir) === id)
          getPhysicalFileSystem().rmSync(dir, { recursive: true });
        else incomplete = true;
      } catch {
        incomplete = true;
      }
    }
    const lines = isRefusal(error) ? error.report : [`Failed: ${describeError(error)}`];
    const warning = "Could not remove all copies from this failed staging attempt.";
    try {
      if (directoryId(stageDir) === stageId)
        NodeFS.writeFileSync(
          NodePath.join(stageDir, "move-report.txt"),
          [
            `styal move-to-t3 --stage-only stopped at step: ${step}`,
            ...lines,
            ...(incomplete ? [warning] : []),
          ].join("\n") + "\n",
          { flag: "wx", mode: 0o600 },
        );
    } catch {
      // A full disk must not hide the error that stopped staging.
    }
    try {
      if (incomplete) log(warning);
    } catch {
      // A closed log must not hide the error either.
    }
    throw error;
  }
}
