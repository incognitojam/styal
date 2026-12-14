// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics globalJsonInEffect:off
// Synchronous renames, stats and node:sqlite reads on stopped homes, like the staging they follow.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";

import { isWindowsRenameLock } from "@t3tools/shared/atomicWrite";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import { SERVICE_RECOVERY_PAUSE_FILE, SERVICE_STATE_FILE } from "../cloud/serviceProtocol.ts";
import { ServiceSnapshot } from "../cloud/bootService.ts";
import { replaceFileDurably, syncDirectory } from "../serviceLauncher.ts";
import { STOCK_ENGINE_VERSION } from "./engine.ts";
import { STAGE_COMPLETE_FILE } from "./firstBoot.ts";
import { MOVED_MARKER_FILE, MovedMarker } from "./marker.ts";
import { fileHash, verifyIncludedFiles, historyRefusal } from "./includeHistory.ts";
import { MoveToT3Refusal } from "./refusal.ts";

/** In the styal home from before styal is stopped until the move or its undo has finished. */
export const JOURNAL_FILE = "move-to-t3-journal.json";

/**
 * - `stopping`: styal's service may be off and staging may be under way; nothing is renamed.
 * - `switching`: the renames into T3 Code's home are under way; `folders` says which.
 * - `moved`: done. styal's service stays off and styal refuses its home.
 * - `undoing`: the renames back are under way.
 */
export const Journal = Schema.Struct({
  historyStamp: Schema.optional(Schema.String),
  stagedDatabaseSha256: Schema.optional(Schema.String),
  phase: Schema.Literals(["stopping", "switching", "moved", "undoing"]),
  t3Home: Schema.String,
  stageDir: Schema.String,
  /** styal's background service as it was before the move; null when this home has none. */
  service: Schema.NullOr(ServiceSnapshot),
  /** The renamed folders by identity, so recovery can tell each layout apart. */
  folders: Schema.optional(
    Schema.Struct({
      staged: Schema.String,
      /** T3 Code's own `userdata` before the move; null when it had none. */
      original: Schema.NullOr(Schema.String),
      setAside: Schema.String,
    }),
  ),
});
export type Journal = typeof Journal.Type;
type Folders = NonNullable<Journal["folders"]>;

const decodeJournal = Schema.decodeUnknownOption(Schema.fromJsonString(Journal));
const StageComplete = Schema.Struct({
  engine: Schema.String,
  ledger: Schema.Number,
  counts: Schema.Struct({
    projects: Schema.Number,
    threads: Schema.Number,
    messages: Schema.Number,
    turnItems: Schema.Number,
  }),
});
const decodeStageComplete = Schema.decodeUnknownOption(Schema.fromJsonString(StageComplete));
const COUNTED_TABLES = {
  projects: "projection_projects",
  threads: "orchestration_v2_projection_threads",
  messages: "orchestration_v2_projection_messages",
  turnItems: "orchestration_v2_projection_turn_items",
} as const;

const refuse = (detail: string, report: ReadonlyArray<string> = [detail]) =>
  new MoveToT3Refusal({ detail, report });

const attempt = <A>(step: string, run: () => A) =>
  Effect.try({
    try: run,
    catch: (cause) =>
      refuse(
        `The move could not finish ${step} (${cause instanceof Error ? cause.message : String(cause)}).`,
        [`Switch: ${step} failed`],
      ),
  });
const durably = (step: string, run: () => Promise<void>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) =>
      refuse(
        `The move could not finish ${step} (${cause instanceof Error ? cause.message : String(cause)}).`,
        [`Switch: ${step} failed`],
      ),
  });

export interface HomePaths {
  readonly journal: string;
  /** In styal's `userdata`, so every styal home that links to that folder sees it. */
  readonly marker: string;
  /** T3 Code's `userdata`, the only folder the move swaps. */
  readonly dest: string;
  /** The staged `userdata`, and where Undo puts T3 Code's data back. */
  readonly staged: string;
  readonly setAside: string;
}

export const homePaths = (
  styalHome: string,
  journal: Pick<Journal, "t3Home" | "stageDir">,
): HomePaths => ({
  journal: NodePath.join(styalHome, JOURNAL_FILE),
  marker: NodePath.join(styalHome, "userdata", MOVED_MARKER_FILE),
  dest: NodePath.join(journal.t3Home, "userdata"),
  staged: NodePath.join(journal.stageDir, "userdata"),
  setAside: NodePath.join(
    journal.t3Home,
    `userdata.before-styal-move-${NodePath.basename(journal.stageDir)}`,
  ),
});

/**
 * A folder is its inode and creation time wherever a rename on its drive puts it; a new folder
 * reusing a deleted one's inode differs in creation time. Device numbers are left out: some file
 * systems, such as btrfs, number a drive anew at each mount.
 */
const identityOf = (stat: NodeFS.BigIntStats | undefined) =>
  stat === undefined ? undefined : `${stat.ino}:${stat.birthtimeNs}`;
const identity = (path: string) =>
  identityOf(NodeFS.lstatSync(path, { bigint: true, throwIfNoEntry: false }));
const deviceOf = (path: string) => NodeFS.lstatSync(path, { bigint: true }).dev;

export const readJournal = Effect.fn("moveToT3.readJournal")(function* (styalHome: string) {
  const path = NodePath.join(styalHome, JOURNAL_FILE);
  const text = yield* attempt("reading its journal", () =>
    NodeFS.existsSync(path) ? NodeFS.readFileSync(path, "utf8") : undefined,
  );
  if (text === undefined) return undefined;
  const journal = decodeJournal(text);
  if (journal._tag === "None")
    return yield* refuse(
      `The move's journal at ${path} cannot be read, so the move cannot tell what it already did. Nothing was changed. Keep that file and ask whoever is helping you move.`,
      ["Journal unreadable"],
    );
  return journal.value;
});

export const writeJournal = (styalHome: string, journal: Journal) =>
  durably("writing its journal", () =>
    replaceFileDurably(
      NodePath.join(styalHome, JOURNAL_FILE),
      JSON.stringify(journal, null, 2) + "\n",
    ),
  );

const removeFile = (step: string, path: string) =>
  durably(step, async () => {
    NodeFS.rmSync(path, { force: true });
    await syncDirectory(NodePath.dirname(path));
  });

const isSqliteBusy = (cause: unknown) =>
  cause instanceof Error &&
  (("errcode" in cause && cause.errcode === 5) ||
    ("code" in cause && cause.code === "SQLITE_BUSY"));

/**
 * An exclusive transaction on a lock file, kept until the scope closes. Its rollback journal is
 * kept in memory, so taking the lock leaves no file behind.
 */
const holdLockFile = (lockPath: string, busy: () => MoveToT3Refusal) =>
  Effect.acquireRelease(
    Effect.try({
      try: () => {
        const db = new NodeSqlite.DatabaseSync(lockPath);
        try {
          db.exec("PRAGMA journal_mode = MEMORY; PRAGMA busy_timeout = 250; BEGIN EXCLUSIVE;");
          return db;
        } catch (cause) {
          db.close();
          throw cause;
        }
      },
      catch: (cause) =>
        isSqliteBusy(cause)
          ? busy()
          : refuse(
              `Could not lock ${lockPath} (${cause instanceof Error ? cause.message : String(cause)}).`,
              ["Lock could not be taken"],
            ),
    }),
    (db) => Effect.sync(() => db.close()),
  );

/** One mover at a time per T3 Code home, released by the system if the mover dies. */
export const holdMoverLock = Effect.fn("moveToT3.holdMoverLock")(function* (t3Home: string) {
  const moveRoot = NodePath.join(t3Home, ".styal-move");
  let existing = moveRoot;
  while (!NodeFS.existsSync(existing)) existing = NodePath.dirname(existing);
  yield* attempt("creating its folder", () =>
    NodeFS.mkdirSync(moveRoot, { recursive: true, mode: 0o700 }),
  );
  // Folders created here, the T3 Code home included, must outlast a power loss like the journal.
  yield* durably("creating its folder", async () => {
    for (let dir = moveRoot; dir !== existing; dir = NodePath.dirname(dir))
      await syncDirectory(NodePath.dirname(dir));
  });
  yield* holdLockFile(NodePath.join(moveRoot, "mover.lock"), () =>
    refuse(`Another \`styal move-to-t3\` is running for ${t3Home}. Nothing changed.`, [
      "Another move is running",
    ]),
  );
});

/** Refuses while T3 Code runs on a `userdata` folder: stock holds this lock while it runs. */
export const refuseT3Running = (userdata: string) => {
  const lockPath = NodePath.join(userdata, "server-owner.sqlite");
  if (!NodeFS.existsSync(lockPath)) return Effect.void;
  return Effect.scoped(
    holdLockFile(lockPath, () =>
      refuse(
        `T3 Code is running on ${userdata}. Quit T3 Code, and stop its background service if you set one up, then retry.`,
        ["T3 Code is running"],
      ),
    ),
  ).pipe(Effect.asVoid);
};

/**
 * A service update on trial restores its database backup over the live database if the trial
 * fails. styal and stock T3 Code keep the same state file; one that cannot be read is unknown.
 */
export const refuseUpdateTrial = Effect.fn("moveToT3.refuseUpdateTrial")(function* (
  home: string,
  app: "styal" | "T3 Code",
) {
  const statePath = NodePath.join(home, "runtime", SERVICE_STATE_FILE);
  // Only a missing file is absent; one that cannot be read throws and is refused.
  const present = (path: string) => NodeFS.statSync(path, { throwIfNoEntry: false }) !== undefined;
  const problem = yield* attempt("reading the service state", () => {
    if (present(NodePath.join(home, "runtime", SERVICE_RECOVERY_PAUSE_FILE)))
      return "stopped recovering its database after an update";
    if (!present(statePath)) return undefined;
    let state: unknown;
    try {
      state = JSON.parse(NodeFS.readFileSync(statePath, "utf8"));
    } catch {
      return `has a service state at ${statePath} that cannot be read`;
    }
    const update = (state as { update?: { status?: unknown } } | null)?.update;
    return update?.status === "pending" ? "is still trying an update" : undefined;
  });
  if (problem !== undefined)
    return yield* refuse(
      `${app}'s background service ${problem}; if that update fails, it puts back an older copy of the database. Start ${app} and leave it running until its service status no longer reports an update in progress, then retry. Nothing changed.`,
      [`${app} service update in progress`],
    );
});

interface ExistingT3Data {
  /** Undefined when they could not be counted. */
  readonly threads: number | undefined;
  /** T3 Code stopped without saving everything into its main database file. */
  readonly unsaved: boolean;
}

/** What `userdata` already holds, read without writing to it. */
const existingT3Data = (userdata: string): ExistingT3Data | undefined => {
  if (!NodeFS.existsSync(userdata)) return undefined;
  const dbPath = NodePath.join(userdata, "statev2.sqlite");
  const unsaved = (NodeFS.statSync(`${dbPath}-wal`, { throwIfNoEntry: false })?.size ?? 0) > 0;
  if (!NodeFS.existsSync(dbPath))
    return {
      // An older T3 Code keeps its threads in state.sqlite.
      threads: NodeFS.existsSync(NodePath.join(userdata, "state.sqlite")) ? undefined : 0,
      unsaved,
    };
  // Immutable: a plain read-only open would leave index files in the folder.
  const url = NodeURL.pathToFileURL(dbPath);
  url.search = "immutable=1";
  try {
    const db = new NodeSqlite.DatabaseSync(url, { readOnly: true });
    try {
      const row = db
        .prepare(
          "SELECT count(*) AS n FROM orchestration_v2_projection_threads WHERE deleted_at IS NULL",
        )
        .get();
      return { threads: Number(row?.n), unsaved };
    } finally {
      db.close();
    }
  } catch {
    return { threads: undefined, unsaved };
  }
};

/**
 * Desktop requires consent for any saved data. The CLI requires it for threads or uncertain history.
 */
export const checkExistingT3Data = Effect.fn("moveToT3.checkExistingT3Data")(function* (
  t3Home: string,
  confirmed: boolean,
  desktopMove = false,
) {
  const userdata = NodePath.join(t3Home, "userdata");
  if (desktopMove) {
    const occupied = yield* attempt(
      "checking T3 Code’s data folder",
      () => identity(userdata) !== undefined && NodeFS.readdirSync(userdata).length > 0,
    );
    if (!occupied) return undefined;
    if (!confirmed)
      return yield* refuse(
        "T3 Code data appeared after the move window opened. Your T3 Code folder is still in place. Quit T3 Code, reopen styal and choose Move now to review the data before setting it aside.",
        ["Desktop move needs confirmation to set aside T3 Code data"],
      );
  }
  if (desktopMove) return "saved app data";
  const existing = yield* attempt("reading T3 Code's existing data", () =>
    existingT3Data(userdata),
  );
  if (existing === undefined) return undefined;
  const holds =
    existing.threads === undefined
      ? "data whose threads could not be counted"
      : existing.threads > 0
        ? `${existing.threads} ${existing.threads === 1 ? "thread" : "threads"}`
        : existing.unsaved
          ? "data T3 Code had not finished saving, which may include threads"
          : undefined;
  if (holds !== undefined && !confirmed)
    return yield* refuse(
      `T3 Code already has ${holds} in ${userdata}. T3 Code will show styal’s threads and settings instead. Undo restores the previous app data folder. The two histories stay separate. Rerun with --set-aside-t3-data to set them aside. Nothing changed.`,
      ["T3 Code already has threads; setting them aside was not confirmed"],
    );
  return holds ?? "no threads";
});

function hasDatabaseJournal(dbPath: string) {
  const wal = NodeFS.lstatSync(dbPath + "-wal", { throwIfNoEntry: false });
  return (
    NodeFS.lstatSync(dbPath + "-journal", { throwIfNoEntry: false }) !== undefined ||
    (wal !== undefined && (!wal.isFile() || wal.size > 0))
  );
}

const databaseChanged = () =>
  refuse(
    "The staging folder cannot be switched in because its database changed after verification.",
    ["Stage not verified: database digest or journal changed"],
  );

const checkInstall = Effect.fn("moveToT3.checkInstall")(function* (journal: Journal) {
  const dbPath = NodePath.join(journal.stageDir, "userdata", "statev2.sqlite");
  const valid = yield* attempt(
    "checking the closed staging database",
    () =>
      !hasDatabaseJournal(dbPath) &&
      fileHash(dbPath) === journal.stagedDatabaseSha256 &&
      !hasDatabaseJournal(dbPath),
  );
  if (!valid) return yield* databaseChanged();
});

/** Verifies the staging folder's completion marker against the staged database. */
export const verifyStage = Effect.fn("moveToT3.verifyStage")(function* (stageDir: string) {
  const markerPath = NodePath.join(stageDir, STAGE_COMPLETE_FILE);
  const notVerified = (why: string) =>
    refuse(`The staging folder ${stageDir} cannot be switched in: ${why}. Nothing was switched.`, [
      `Stage not verified: ${why}`,
    ]);
  const text = yield* attempt("reading the staging folder", () =>
    NodeFS.existsSync(markerPath) ? NodeFS.readFileSync(markerPath, "utf8") : undefined,
  );
  if (text === undefined) return yield* notVerified(`it has no ${STAGE_COMPLETE_FILE}`);
  const marker = decodeStageComplete(text);
  if (marker._tag === "None") return yield* notVerified(`its ${STAGE_COMPLETE_FILE} is not valid`);
  if (marker.value.engine !== STOCK_ENGINE_VERSION)
    return yield* notVerified(`it was checked with T3 Code ${marker.value.engine}`);
  const dbPath = NodePath.join(stageDir, "userdata", "statev2.sqlite");
  const found = yield* attempt("reading the staged database", () => {
    const file = NodeFS.lstatSync(dbPath, { throwIfNoEntry: false });
    if (!file?.isFile() || file.nlink !== 1) return undefined;
    if (hasDatabaseJournal(dbPath)) return "open";
    // Read-write so closing removes the WAL and index files a reader leaves; nothing is written.
    const db = new NodeSqlite.DatabaseSync(dbPath);
    try {
      const count = (sql: string) => Number(db.prepare(sql).get()?.n);
      return {
        ledger: count("SELECT max(migration_id) AS n FROM effect_sql_migrations"),
        counts: Object.fromEntries(
          Object.entries(COUNTED_TABLES).map(([name, table]) => [
            name,
            count(`SELECT count(*) AS n FROM ${table}`),
          ]),
        ),
      };
    } finally {
      db.close();
    }
  });
  if (found === undefined) return yield* notVerified("its database is missing");
  if (found === "open") return yield* notVerified("its database was opened after it was checked");
  if (
    found.ledger !== marker.value.ledger ||
    Object.entries(marker.value.counts).some(([name, n]) => found.counts[name] !== n)
  )
    return yield* notVerified("its database changed after it was checked");
  // Hash only after closing SQLite. A recovery must never open or hash an installed home.
  const digest = yield* attempt("checking the closed staging database", () => fileHash(dbPath));
  if (yield* attempt("checking the staging journal", () => hasDatabaseJournal(dbPath)))
    return yield* notVerified("its database was opened after it was checked");
  return digest;
});

/**
 * A rename within one drive. Windows refuses one while anything, such as antivirus or the search
 * indexer, holds a file inside; that is retried for about ten seconds, then refused.
 */
const renameFolder = Effect.fn("moveToT3.renameFolder")(function* (
  from: string,
  to: string,
  platform: NodeJS.Platform,
  beforeRename: Effect.Effect<void, MoveToT3Refusal> = Effect.void,
) {
  const fs = yield* FileSystem.FileSystem;
  yield* Effect.andThen(beforeRename, fs.rename(from, to)).pipe(
    Effect.retry({
      times: 50,
      schedule: Schedule.spaced("200 millis"),
      while: (error) =>
        error._tag !== "MoveToT3Refusal" && platform === "win32" && isWindowsRenameLock(error),
    }),
    Effect.mapError((error) =>
      error._tag === "MoveToT3Refusal"
        ? error
        : refuse(
            platform === "win32" && isWindowsRenameLock(error)
              ? `Windows kept a file inside ${from} open, so it could not be renamed. This is usually antivirus, the search indexer or a program still closing. Wait a minute, then retry.`
              : `Could not rename ${from} to ${to} (${error.message}).`,
            [
              platform === "win32" && isWindowsRenameLock(error)
                ? "Switch: rename blocked by an open file"
                : "Switch: rename failed",
            ],
          ),
    ),
  );
  yield* durably("saving the rename", async () => {
    await syncDirectory(NodePath.dirname(from));
    await syncDirectory(NodePath.dirname(to));
  });
});

const writeMarker = (paths: HomePaths, journal: Journal, folders: Folders) => {
  const marker: typeof MovedMarker.Type = {
    t3Home: journal.t3Home,
    stageDir: journal.stageDir,
    setAside: folders.original === null ? null : folders.setAside,
  };
  return durably("marking styal's home as moved", () =>
    replaceFileDurably(paths.marker, JSON.stringify(marker, null, 2) + "\n"),
  );
};

/** Flushes every file and folder under `dir` to disk. */
async function syncTree(dir: string, platform: NodeJS.Platform): Promise<void> {
  for (const entry of await NodeFSP.readdir(dir, { withFileTypes: true })) {
    const path = NodePath.join(dir, entry.name);
    if (entry.isDirectory()) await syncTree(path, platform);
    else if (entry.isFile()) {
      // Windows needs a writable handle to flush even a read-only staged copy.
      const mode = platform === "win32" ? (await NodeFSP.stat(path)).mode & 0o777 : undefined;
      const readOnly = mode !== undefined && (mode & 0o200) === 0;
      if (readOnly) await NodeFSP.chmod(path, mode | 0o200);
      try {
        await using handle = await NodeFSP.open(path, platform === "win32" ? "r+" : "r");
        await handle.sync();
      } finally {
        if (readOnly) await NodeFSP.chmod(path, mode);
      }
    }
  }
  await syncDirectory(dir);
}

type Layout = "before" | "aside" | "moved";

/** Which of the layouts the renames pass through is on disk, if any. */
const layoutOf = (paths: HomePaths, folders: Folders): Layout | undefined => {
  const dest = identity(paths.dest);
  const staged = identity(paths.staged);
  const setAside = identity(paths.setAside);
  const original = folders.original ?? undefined;
  if (staged === folders.staged && dest === original && setAside === undefined) return "before";
  if (original && staged === folders.staged && dest === undefined && setAside === original)
    return "aside";
  if (staged === undefined && dest === folders.staged && setAside === original) return "moved";
  return undefined;
};

const unknownLayout = (paths: HomePaths, folders: Folders) =>
  refuse(
    `The folders the move renames are not in any state the move leaves them in, so it changes nothing rather than guess. It expects the moved data at ${paths.dest} or ${paths.staged}${folders.original === null ? `, and nothing else at ${paths.dest}` : `, and T3 Code's earlier data at ${paths.dest} or ${paths.setAside}`}. Keep the journal at ${paths.journal} and ask whoever is helping you move.`,
    ["Switch: folders in an unknown state"],
  );

/** Beside data that came back from T3 Code's home, which may hold work done in T3 Code. */
const RETURNED_FILE = "returned-from-t3.json";

/**
 * An interrupted switch can be finished only once T3 Code's own
 * data has been set aside, or the staged data is already in place.
 */
export const resumableLayout = (styalHome: string, journal: Journal) => {
  if (journal.folders === undefined) return undefined;
  const layout = layoutOf(homePaths(styalHome, journal), journal.folders);
  return layout === "aside" || layout === "moved" ? layout : undefined;
};

/** A step of the move or its undo has finished; tests stop the move here as a kill would. */
export type StepHook = (step: MoveStep) => Effect.Effect<void>;
export type MoveStep =
  | "journal-written"
  | "service-suspended"
  | "staged"
  | "marker-written"
  | "switch-journaled"
  | "set-aside"
  | "moved-in"
  | "undo-journaled"
  | "moved-out"
  | "set-aside-returned"
  | "marker-removed"
  | "service-resumed";

/**
 * Checks T3 Code is not running on either folder, counts its threads, records the folders, marks
 * styal's home, and renames until T3 Code's `userdata` is the staged one. A resumed switch (see
 * `resumableLayout`) checks the staged data again first.
 */
export const switchIn = Effect.fn("moveToT3.switchIn")(function* (input: {
  readonly styalHome: string;
  readonly journal: Journal;
  readonly platform: NodeJS.Platform;
  readonly setAsideT3Data: boolean;
  readonly desktopMove: boolean;
  /** Refuses while an update on trial in T3 Code's home could restore an older database. */
  readonly checkT3: Effect.Effect<void, MoveToT3Refusal>;
  readonly step: StepHook;
}) {
  const paths = homePaths(input.styalHome, input.journal);
  let journal = input.journal;
  let holds: string | undefined;
  if (journal.folders === undefined) {
    // While the journal says `stopping`, recovery only ever rolls back.
    const staged = identity(paths.staged);
    if (staged === undefined)
      return yield* refuse(`The staged data at ${paths.staged} is missing.`, [
        "Switch: staged data missing",
      ]);
    // The home itself may be a link to the drive the renames happen on.
    const t3Device = NodeFS.statSync(journal.t3Home, { bigint: true }).dev;
    if (
      deviceOf(paths.staged) !== t3Device ||
      (identity(paths.dest) !== undefined && deviceOf(paths.dest) !== t3Device)
    )
      return yield* refuse(
        `The staging folder and ${paths.dest} are not on the same drive as ${journal.t3Home}, so they cannot be swapped by renaming. Nothing was switched.`,
        ["Switch: not on one drive"],
      );
    // The staged files must survive a power loss once the switch is recorded.
    yield* durably("saving the staged data", async () => {
      await syncTree(paths.staged, input.platform);
      const complete = await NodeFSP.open(
        NodePath.join(journal.stageDir, STAGE_COMPLETE_FILE),
        "r+",
      );
      try {
        await complete.sync();
      } finally {
        await complete.close();
      }
      for (const dir of [journal.stageDir, NodePath.dirname(journal.stageDir), journal.t3Home])
        await syncDirectory(dir);
    });
    yield* refuseT3Running(paths.dest);
    yield* refuseT3Running(paths.staged);
    yield* input.checkT3;
    holds = yield* checkExistingT3Data(journal.t3Home, input.setAsideT3Data, input.desktopMove);
    const folders = { staged, original: identity(paths.dest) ?? null, setAside: paths.setAside };
    // Marked first, so styal cannot reopen its home once a switch may resume.
    yield* writeMarker(paths, journal, folders);
    yield* input.step("marker-written");
    journal = { ...journal, phase: "switching", folders };
    yield* writeJournal(input.styalHome, journal);
    yield* input.step("switch-journaled");
  } else {
    const folders = journal.folders;
    if (!resumableLayout(input.styalHome, journal))
      return yield* unknownLayout(paths, journal.folders);
    if (identity(paths.staged) !== undefined) {
      const digest = yield* verifyStage(journal.stageDir);
      // For an older journal the marker check establishes this attempt's baseline.
      if (journal.stagedDatabaseSha256 !== undefined && digest !== journal.stagedDatabaseSha256)
        return yield* databaseChanged();
      journal = { ...journal, stagedDatabaseSha256: digest };
    }
    yield* writeMarker(paths, journal, folders);
    for (const folder of [paths.staged, paths.setAside, paths.dest]) yield* refuseT3Running(folder);
    yield* input.checkT3;
  }
  const folders = journal.folders!;
  for (;;) {
    const layout = layoutOf(paths, folders);
    if (layout === "moved") break;
    if (layout === undefined) return yield* unknownLayout(paths, folders);
    if (journal.historyStamp) {
      const dir = layout === "before" ? paths.dest : paths.setAside;
      yield* refuseT3Running(dir);
      const token = journal.historyStamp;
      yield* Effect.try({
        try: () => verifyIncludedFiles(dir, paths.staged, journal.stageDir, token),
        catch: historyRefusal,
      });
      yield* refuseT3Running(dir);
      yield* refuseT3Running(paths.staged);
    }
    if (layout === "before" && folders.original !== null) {
      if (input.desktopMove && !input.setAsideT3Data)
        yield* checkExistingT3Data(journal.t3Home, false, true);
      yield* renameFolder(paths.dest, paths.setAside, input.platform);
      yield* input.step("set-aside");
    } else {
      yield* renameFolder(paths.staged, paths.dest, input.platform, checkInstall(journal));
      yield* input.step("moved-in");
    }
  }
  journal = { ...journal, phase: "moved" };
  yield* writeJournal(input.styalHome, journal);
  return { journal, holds };
});

/**
 * Renames back until T3 Code's own data is where it was and the moved data is in its staging
 * folder, removes the mark, and restores styal's service. Safe to repeat from any point.
 */
export const switchOut = Effect.fn("moveToT3.switchOut")(function* (input: {
  readonly styalHome: string;
  readonly journal: Journal;
  readonly platform: NodeJS.Platform;
  readonly checkT3: Effect.Effect<void, MoveToT3Refusal>;
  readonly resumeService: Effect.Effect<void, MoveToT3Refusal>;
  readonly step: StepHook;
}) {
  const paths = homePaths(input.styalHome, input.journal);
  let journal = input.journal;
  if (journal.folders !== undefined) {
    const folders = journal.folders;
    const layout = layoutOf(paths, folders);
    if (layout === undefined) return yield* unknownLayout(paths, folders);
    // Nothing was renamed yet, so nothing is, and a running T3 Code need not be quit.
    if (layout !== "before") {
      for (const folder of [paths.dest, paths.staged, paths.setAside])
        yield* refuseT3Running(folder);
      yield* input.checkT3;
    }
    if (journal.phase !== "undoing") {
      journal = { ...journal, phase: "undoing" };
      yield* writeJournal(input.styalHome, journal);
      yield* input.step("undo-journaled");
    }
    for (;;) {
      const current = layoutOf(paths, folders);
      if (current === undefined) return yield* unknownLayout(paths, folders);
      if (current === "before") break;
      if (current === "moved") {
        // Recorded first, so the staging folder never holds T3 Code's work unlabelled. That folder
        // may have been cleaned up since the move.
        yield* durably("labelling the data coming back", async () => {
          NodeFS.mkdirSync(journal.stageDir, { recursive: true, mode: 0o700 });
          await syncDirectory(NodePath.dirname(journal.stageDir));
          await replaceFileDurably(
            NodePath.join(journal.stageDir, RETURNED_FILE),
            JSON.stringify(
              {
                userdata: paths.staged,
                from: paths.dest,
                note: "T3 Code’s app data at the time of Undo. This folder was kept separate from styal.",
              },
              null,
              2,
            ) + "\n",
          );
        });
        yield* renameFolder(paths.dest, paths.staged, input.platform);
        yield* input.step("moved-out");
      } else {
        yield* renameFolder(paths.setAside, paths.dest, input.platform);
        yield* input.step("set-aside-returned");
      }
    }
    // Once the marker is gone, either app may create new data before service recovery finishes.
    yield* writeJournal(input.styalHome, { ...journal, folders: undefined });
  }
  yield* removeFile("removing the moved mark", paths.marker);
  yield* input.step("marker-removed");
  if (journal.service !== null) {
    yield* input.resumeService;
    yield* input.step("service-resumed");
  }
  yield* removeFile("removing its journal", paths.journal);
  return NodeFS.existsSync(NodePath.join(journal.stageDir, RETURNED_FILE)) &&
    NodeFS.existsSync(paths.staged)
    ? paths.staged
    : undefined;
});
