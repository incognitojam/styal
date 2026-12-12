// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics globalJsonInEffect:off
// Synchronous renames, stats and node:sqlite reads on stopped homes, like the staging they follow.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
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
import { MOVE_FENCE_FILE, MOVED_MARKER_FILE, MovedMarker } from "./marker.ts";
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
  phase: Schema.Literals(["stopping", "switching", "moved", "undoing"]),
  t3Home: Schema.String,
  stageDir: Schema.String,
  /** styal's `userdata` and the T3 Code home, so a copied journal or a replaced home is refused. */
  source: Schema.String,
  t3HomeId: Schema.String,
  /** styal's background service as it was before the move; null when this home has none. */
  service: Schema.NullOr(ServiceSnapshot),
  /** The renamed folders by identity, so recovery can tell each layout apart. */
  folders: Schema.optional(
    Schema.Struct({
      staged: Schema.String,
      /** T3 Code's own `userdata` before the move; null when it had none. */
      original: Schema.NullOr(Schema.String),
      setAside: Schema.String,
      /** Whether setting aside T3 Code's threads was confirmed when the switch began. */
      consented: Schema.Boolean,
      /** Each `userdata` T3 Code created mid-switch, recorded before the move set it aside. */
      appeared: Schema.optional(
        Schema.Array(Schema.Struct({ path: Schema.String, id: Schema.String })),
      ),
    }),
  ),
});
export type Journal = typeof Journal.Type;
type Folders = NonNullable<Journal["folders"]>;

const decodeJournal = Schema.decodeUnknownOption(Schema.fromJsonString(Journal));
const decodeMarker = Schema.decodeUnknownOption(Schema.fromJsonString(MovedMarker));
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
  /** Where a `userdata` that appeared mid-switch, such as from T3 Code starting, is kept. */
  readonly appeared: string;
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
  appeared: NodePath.join(
    journal.t3Home,
    `userdata.appeared-during-styal-move-${NodePath.basename(journal.stageDir)}`,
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
/** The folder a home path names, through any links to it. */
export const homeIdentity = (path: string) =>
  identityOf(NodeFS.statSync(path, { bigint: true, throwIfNoEntry: false })) ?? "missing";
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

/** Starts a move's journal, failing if another move has started one meanwhile. */
export const createJournal = (styalHome: string, journal: Journal) =>
  Effect.tryPromise({
    try: async () => {
      const path = NodePath.join(styalHome, JOURNAL_FILE);
      const partial = `${path}.${NodeCrypto.randomUUID()}.partial`;
      try {
        const handle = await NodeFSP.open(partial, "wx", 0o600);
        try {
          await handle.writeFile(JSON.stringify(journal, null, 2) + "\n", "utf8");
          await handle.sync();
        } finally {
          await handle.close();
        }
        // A hard link never replaces, unlike a rename.
        await NodeFSP.link(partial, path);
      } finally {
        await NodeFSP.rm(partial, { force: true });
      }
      await syncDirectory(styalHome);
    },
    catch: (cause) =>
      (cause as NodeJS.ErrnoException).code === "EEXIST"
        ? refuse("Another `styal move-to-t3` has started on this styal home. Nothing changed.", [
            "Another move started",
          ])
        : refuse(
            `The move could not write its journal (${cause instanceof Error ? cause.message : String(cause)}). Nothing changed.`,
            ["Journal could not be written"],
          ),
  });

const writeJournal = (styalHome: string, journal: Journal) =>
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
 * kept in memory, so the file can be renamed with its folder without leaving a journal behind.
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
  // A link would let renaming T3 Code's userdata carry the staging folder and this lock with it.
  for (const path of [moveRoot, NodePath.join(t3Home, "userdata")]) {
    const stat = yield* attempt("checking T3 Code's home", () =>
      NodeFS.lstatSync(path, { throwIfNoEntry: false }),
    );
    if (stat !== undefined && !stat.isDirectory())
      return yield* refuse(
        `${path} is a link or a file, not a folder. The move swaps folders by renaming them, so it changes nothing rather than follow it. Nothing changed.`,
        ["T3 Code home has a link where a folder belongs"],
      );
  }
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

const t3Running = (userdata: string) =>
  refuse(
    `T3 Code is running on ${userdata}. Quit T3 Code, and stop its background service if you set one up, then retry.`,
    ["T3 Code is running"],
  );

/**
 * Takes stock's own lock on a `userdata` folder, creating its file as stock does. Outside Windows
 * it is held until the scope closes and moves with the folder, so T3 Code cannot start in it. On
 * Windows it is released at once: a T3 Code started since holds files open, so renaming fails.
 */
export const lockFolder = Effect.fn("moveToT3.lockFolder")(function* (
  userdata: string,
  platform: NodeJS.Platform,
) {
  const locked = identity(userdata);
  if (locked === undefined)
    return yield* refuse(`${userdata} is missing.`, ["Switch: folder missing"]);
  const lockPath = NodePath.join(userdata, "server-owner.sqlite");
  // A linked lock is not in the folder, so it neither travels with it nor shows who uses it.
  if (NodeFS.lstatSync(lockPath, { throwIfNoEntry: false })?.isSymbolicLink())
    return yield* refuse(
      `${lockPath} is a link. The move cannot tell who uses T3 Code's data through it, so it changes nothing. Replace it with T3 Code's own file, then retry.`,
      ["Switch: linked lock file"],
    );
  const held = holdLockFile(lockPath, () => t3Running(userdata));
  yield* platform === "win32" ? Effect.scoped(held) : held;
  if (identity(userdata) !== locked)
    return yield* refuse(
      `${userdata} was replaced while the move locked it. Nothing more was switched.`,
      ["Switch: folder replaced while locking"],
    );
  return locked;
});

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
 * Refuses unless setting `userdata` aside was confirmed or loses no threads. Says what is there.
 */
export const checkExistingT3Data = (t3Home: string, confirmed: boolean) =>
  consentFor(NodePath.join(t3Home, "userdata"), NodePath.join(t3Home, "userdata"), confirmed);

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
    if (!NodeFS.statSync(dbPath, { throwIfNoEntry: false })?.isFile()) return undefined;
    if (
      NodeFS.existsSync(`${dbPath}-journal`) ||
      (NodeFS.statSync(`${dbPath}-wal`, { throwIfNoEntry: false })?.size ?? 0) > 0
    )
      return "open";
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
  return marker.value;
});

/**
 * A rename within one drive. Windows refuses one while anything, such as antivirus or the search
 * indexer, holds a file inside; that is retried for about ten seconds, then refused.
 */
const renameFolder = Effect.fn("moveToT3.renameFolder")(function* (
  from: string,
  to: string,
  platform: NodeJS.Platform,
) {
  const fs = yield* FileSystem.FileSystem;
  if (NodeFS.lstatSync(from, { throwIfNoEntry: false })?.isDirectory() !== true)
    return yield* refuse(`${from} is not a folder, so the move does not rename it.`, [
      "Switch: not a folder",
    ]);
  const moving = identity(from);
  // Never replace: a rename onto an empty folder would succeed on Linux.
  if (identity(to) !== undefined)
    return yield* refuse(`${to} appeared during the move. Nothing more was renamed.`, [
      "Switch: rename target appeared",
    ]);
  yield* fs.rename(from, to).pipe(
    Effect.retry({
      times: 50,
      schedule: Schedule.spaced("200 millis"),
      while: (error) => platform === "win32" && isWindowsRenameLock(error),
    }),
    Effect.mapError((error) =>
      refuse(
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
  // Another program could swap the source between the check and the rename: put it back.
  if (
    identity(to) !== moving ||
    NodeFS.lstatSync(to, { throwIfNoEntry: false })?.isDirectory() !== true
  ) {
    yield* fs.rename(to, from).pipe(Effect.ignore);
    return yield* refuse(`${from} changed while the move renamed it. Nothing more was renamed.`, [
      "Switch: folder changed while renaming",
    ]);
  }
  yield* durably("saving the rename", async () => {
    await syncDirectory(NodePath.dirname(from));
    await syncDirectory(NodePath.dirname(to));
  });
});

/** The attempt that marked styal's data, read from the mark; undefined when there is none. */
export const markedBy = (marker: string) => {
  const text = NodeFS.existsSync(marker) ? NodeFS.readFileSync(marker, "utf8") : undefined;
  if (text === undefined) return undefined;
  const owner = decodeMarker(text);
  return owner._tag === "Some" ? owner.value.stageDir : "unreadable";
};

const anotherMove = (paths: HomePaths) =>
  refuse(
    `${paths.marker} says another \`styal move-to-t3\`, through another styal home linked to the same data, moved this data. Nothing more was changed. Undo that move from the styal home it was run from first.`,
    ["Another move of this data"],
  );

const writeMarker = Effect.fn("moveToT3.writeMarker")(function* (
  paths: HomePaths,
  journal: Journal,
  folders: Folders,
) {
  // Another styal home linked to the same data may have moved it meanwhile.
  const owner = yield* attempt("reading styal's mark", () => markedBy(paths.marker));
  if (owner !== undefined && owner !== journal.stageDir) return yield* anotherMove(paths);
  const marker: typeof MovedMarker.Type = {
    t3Home: journal.t3Home,
    stageDir: journal.stageDir,
    setAside: folders.original === null ? null : folders.setAside,
  };
  yield* durably("marking styal's home as moved", () =>
    replaceFileDurably(paths.marker, JSON.stringify(marker, null, 2) + "\n"),
  );
});

/** Flushes every file and folder under `dir` to disk. */
async function syncTree(dir: string): Promise<void> {
  for (const entry of await NodeFSP.readdir(dir, { withFileTypes: true })) {
    const path = NodePath.join(dir, entry.name);
    if (entry.isDirectory()) await syncTree(path);
    else if (entry.isFile()) {
      // Read-write: Windows refuses to flush a read-only handle.
      const handle = await NodeFSP.open(path, "r+");
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
    }
  }
  await syncDirectory(dir);
}

/** Beside the staged data: each staged file as it was when the switch began. */
const MANIFEST_FILE = "switch-manifest.json";

/**
 * Every staged entry: folders, files by identity, size and modification time, and links by
 * target, so an interrupted switch publishes only what was verified. Stock's lock file is left
 * out: it never holds data, and the switch creates it when missing.
 */
const manifestOf = (dir: string) =>
  (NodeFS.readdirSync(dir, { recursive: true, withFileTypes: true }) as NodeFS.Dirent[])
    .map((entry) => {
      const full = NodePath.join(entry.parentPath, entry.name);
      const relative = NodePath.relative(dir, full);
      if (relative === "server-owner.sqlite") return undefined;
      const stat = NodeFS.lstatSync(full, { bigint: true });
      if (stat.isSymbolicLink()) return `${relative} link ${NodeFS.readlinkSync(full)}`;
      if (stat.isDirectory()) return `${relative} folder`;
      return `${relative} ${stat.size} ${stat.mtimeNs} ${identityOf(stat)}`;
    })
    .filter((line) => line !== undefined)
    .toSorted();

const verifyManifest = Effect.fn("moveToT3.verifyManifest")(function* (
  stageDir: string,
  staged: string,
) {
  const matches = yield* attempt("checking the staged files", () => {
    const path = NodePath.join(stageDir, MANIFEST_FILE);
    if (!NodeFS.existsSync(path)) return false;
    return JSON.stringify(manifestOf(staged)) === NodeFS.readFileSync(path, "utf8");
  });
  if (!matches)
    return yield* refuse(
      `The staged data in ${staged} changed after the switch began, so it is not switched in. Nothing more was switched.`,
      ["Stage not verified: files changed after the switch began"],
    );
});

/**
 * `intruder`: the staged and earlier data are where the gap between renames leaves them, and a
 * new `userdata` appeared in between. The switch never moves it; only undo sets it aside.
 */
type Layout = "before" | "aside" | "moved" | "intruder";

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
  if (staged === folders.staged && dest !== undefined && dest !== original && setAside === original)
    return "intruder";
  return undefined;
};

const unknownLayout = (paths: HomePaths, folders: Folders) =>
  refuse(
    `The folders the move renames are not in any state the move leaves them in, so it changes nothing rather than guess. It expects the moved data at ${paths.dest} or ${paths.staged}${folders.original === null ? `, and nothing else at ${paths.dest}` : `, and T3 Code's earlier data at ${paths.dest} or ${paths.setAside}`}. Keep the journal at ${paths.journal} and ask whoever is helping you move.`,
    ["Switch: folders in an unknown state"],
  );

/** Where the open-file check looks; tests point it at fakes. */
export interface OpenFileProbe {
  readonly lsof: string;
  readonly proc: string;
  /** Only these processes; tests scope the check to their own so the host's cannot interfere. */
  readonly only?: () => ReadonlyArray<number>;
}
const defaultOpenFileProbe: OpenFileProbe = { lsof: "/usr/sbin/lsof", proc: "/proc" };

const errnoOf = (cause: unknown) => (cause as NodeJS.ErrnoException | undefined)?.code;

/**
 * Other processes with a file open in `folder`, or a throw when that cannot be told. Linux
 * matches each open file of this user's processes by identity through /proc; macOS asks lsof.
 * Windows needs neither: it refuses to rename a folder holding an open file.
 */
export const findOpeners = (
  folder: string,
  platform: NodeJS.Platform,
  probe: OpenFileProbe = defaultOpenFileProbe,
): ReadonlyArray<number> => {
  if (platform === "win32") return [];
  const real = NodeFS.realpathSync.native(folder);
  const pids = new Set<number>();
  if (platform === "linux") {
    const uid = NodeProcess.getuid?.();
    const key = (stat: NodeFS.BigIntStats) => `${stat.dev}:${stat.ino}`;
    // Matched by identity, so another spelling of the same path, through a link or mount, counts.
    const inside = new Set([key(NodeFS.lstatSync(real, { bigint: true }))]);
    for (const entry of NodeFS.readdirSync(real, {
      recursive: true,
      withFileTypes: true,
    }) as NodeFS.Dirent[])
      inside.add(
        key(NodeFS.lstatSync(NodePath.join(entry.parentPath, entry.name), { bigint: true })),
      );
    const statusOf = (entry: string) => {
      try {
        return NodeFS.readFileSync(NodePath.join(entry, "status"), "utf8");
      } catch (cause) {
        if (errnoOf(cause) === "ENOENT") return undefined;
        throw cause;
      }
    };
    const capabilities = (status: string) =>
      BigInt(`0x${/^CapPrm:\s*([0-9a-f]+)$/m.exec(status)?.[1] ?? "0"}`);
    const own = capabilities(statusOf(NodePath.join(probe.proc, "self")) ?? "");
    const privileged = (status: string) => (capabilities(status) & ~own) !== 0n;
    /** A process on its way out hides its files for a moment before it becomes a zombie. */
    const exited = (entry: string) => {
      for (let attempt = 0; attempt < 25; attempt++) {
        let state: string | undefined;
        try {
          state = /\) (\S)/.exec(NodeFS.readFileSync(NodePath.join(entry, "stat"), "utf8"))?.[1];
        } catch (cause) {
          if (errnoOf(cause) === "ENOENT") return true;
          throw cause;
        }
        if (state === "Z" || state === "X") return true;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      }
      return false;
    };
    /**
     * Whether a process whose open files the kernel keeps from this one cannot be this user's
     * T3 Code by its own credentials: it has exited, runs or acts as another user, or holds
     * capabilities this process lacks. Anything else unreadable counts as holding the folder.
     */
    const exempt = (entry: string) => {
      const status = statusOf(entry);
      if (status === undefined) return true;
      const uids = /^Uid:\s+(.*)$/m.exec(status)?.[1]?.trim().split(/\s+/).map(Number) ?? [];
      if (uid !== undefined && !(uids.length > 0 && uids.every((each) => each === uid)))
        return true;
      if (privileged(status)) return true;
      return exited(entry);
    };
    const cannotRead = (pid: string, what: string, cause: unknown) => {
      const name = /^Name:\s*(.*)$/m.exec(statusOf(NodePath.join(probe.proc, pid)) ?? "")?.[1];
      return new Error(
        `could not read ${what} of process ${pid}${name ? ` (${name.trim()})` : ""}: ${errnoOf(cause)}`,
        { cause },
      );
    };
    const scope = probe.only?.().map(String);
    for (const pid of scope ?? NodeFS.readdirSync(probe.proc)) {
      if (!/^\d+$/.test(pid) || Number(pid) === NodeProcess.pid) continue;
      const entry = NodePath.join(probe.proc, pid);
      // Every process whose open files can be read is checked, whoever it runs as.
      let fds: string[];
      try {
        fds = NodeFS.readdirSync(NodePath.join(entry, "fd"));
      } catch (cause) {
        if (errnoOf(cause) === "ENOENT") continue;
        if (errnoOf(cause) === "EACCES" && exempt(entry)) continue;
        throw cannotRead(pid, "the open files", cause);
      }
      for (const fd of fds) {
        let stat: NodeFS.BigIntStats;
        try {
          stat = NodeFS.statSync(NodePath.join(entry, "fd", fd), { bigint: true });
        } catch (cause) {
          if (errnoOf(cause) === "ENOENT") continue; // Closed meanwhile.
          // The next one may still be readable, and be the lock.
          if (errnoOf(cause) === "EACCES" && exempt(entry)) continue;
          throw cannotRead(pid, "an open file", cause);
        }
        if (inside.has(key(stat))) pids.add(Number(pid));
      }
    }
    return [...pids];
  }
  const only = probe.only?.();
  if (only !== undefined && only.length === 0) return [];
  const scope = only === undefined ? [] : ["-a", "-p", only.join(",")];
  const lsof = NodeChildProcess.spawnSync(probe.lsof, ["-nP", "-F", "p", ...scope, "+D", real], {
    encoding: "utf8",
    timeout: 60_000,
  });
  const output = () => `${lsof.stderr.trim()} ${lsof.stdout.trim()}`.trim().slice(0, 300);
  if (lsof.error !== undefined) throw lsof.error;
  // lsof exits 1 both when nothing is open there and on many errors, which it reports on stderr.
  if ((lsof.status !== 0 && lsof.status !== 1) || lsof.stderr.trim() !== "")
    throw new Error(`lsof exited ${lsof.status}: ${output()}`);
  let owner: string | undefined;
  for (const line of lsof.stdout.split("\n")) {
    if (line === "") continue;
    // A file record belongs to the process record before it.
    if (owner !== undefined && /^f\S+$/.test(line)) continue;
    owner = /^p(\d+)$/.exec(line)?.[1];
    if (owner === undefined) throw new Error(`lsof printed what the move cannot read: ${output()}`);
    if (Number(owner) !== NodeProcess.pid) pids.add(Number(owner));
  }
  return [...pids];
};

/** Whether a program has a file open in `folder`, or that cannot be told; undefined if free. */
const heldBecause = (folder: string, platform: NodeJS.Platform, probe: OpenFileProbe) => {
  try {
    const pids = findOpeners(folder, platform, probe);
    return pids.length === 0
      ? undefined
      : { why: `process ${pids.join(", ")} has a file open there` };
  } catch (cause) {
    return {
      why: `the move could not tell whether a program has a file open there (${cause instanceof Error ? cause.message : String(cause)})`,
    };
  }
};

/** Beside data that came back from T3 Code's home, which may hold work done in T3 Code. */
const RETURNED_FILE = "returned-from-t3.json";

/**
 * Refuses before anything enters `userdata`, or undo leaves it empty, while a process holds a
 * file in a journaled folder that left it: it opened that while it was `userdata` and could lock
 * it later while writing by name into what is there now. One such folder goes back while
 * `userdata` is empty, whether held or unchecked.
 */
const refuseHeldOutside = Effect.fn("moveToT3.refuseHeldOutside")(function* (
  paths: HomePaths,
  journal: Journal,
  platform: NodeJS.Platform,
  probe: OpenFileProbe,
  next: string,
) {
  const folders = journal.folders;
  if (platform === "win32" || folders === undefined) return;
  // The folders that were at userdata in this attempt; the staged data only once it came back.
  const returnedFromT3 = NodeFS.existsSync(NodePath.join(journal.stageDir, RETURNED_FILE));
  // A kept folder is at its recorded name, or still at userdata when its rename never ran.
  const lost = (folders.appeared ?? []).find(
    ({ path, id }) => identity(path) !== id && identity(paths.dest) !== id,
  );
  if (lost !== undefined)
    return yield* refuse(
      `${lost.path}, which the move kept aside, is missing or was replaced, so the move changes nothing rather than guess. Keep the journal at ${paths.journal} and ask whoever is helping you move.`,
      ["Switch: a kept folder is missing"],
    );
  const seen = new Set<string>();
  const recorded = [
    { path: paths.setAside, id: folders.original },
    ...(folders.appeared ?? []),
    ...(returnedFromT3 ? [{ path: paths.staged, id: folders.staged }] : []),
  ].filter(({ path, id }) => {
    if (id === null || seen.has(id) || identity(path) !== id) return false;
    seen.add(id);
    return NodeFS.lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
  });
  const held = recorded.flatMap(({ path }) => {
    const found = heldBecause(path, platform, probe);
    return found === undefined ? [] : [{ folder: path, ...found }];
  });
  if (held.length === 0) return;
  // Putting a recorded folder back where it was is safe whether or not it could be checked.
  const only = held.length === 1 ? held[0]!.folder : undefined;
  const returned =
    only !== undefined &&
    identity(paths.dest) === undefined &&
    (yield* renameFolder(only, paths.dest, platform).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    ));
  return yield* refuse(
    `${held.map(({ folder, why }) => `${folder}: ${why}`).join("; ")}. This is usually T3 Code starting while the move ran${returned ? `, so ${only} was put back at ${paths.dest}` : ""}. Quit T3 Code, then ${next}.`,
    ["Switch: a program holds a folder the move set aside"],
  );
});

/** Refuses to set aside threads without consent, after counting what was actually set aside. */
const consentFor = Effect.fn("moveToT3.consentFor")(function* (
  userdata: string,
  shownAs: string,
  confirmed: boolean,
) {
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
      `T3 Code already has ${holds} in ${shownAs}. The move does not merge: it renames that folder aside, keeps it, and Undo brings it back. To keep using those threads in T3 Code instead, first bring them into styal with Settings → Import data. Rerun with --set-aside-t3-data to set them aside. Nothing changed.`,
      ["T3 Code already has threads; setting them aside was not confirmed"],
    );
  return holds ?? "no threads";
});

/** The first name for a folder that appeared mid-switch that nothing has taken yet. */
const freeAppearedName = (appeared: string) => {
  for (let n = 1; ; n++) {
    const name = n === 1 ? appeared : `${appeared}-${n}`;
    if (identity(name) === undefined) return name;
  }
};

/** Removes styal's mark only if this attempt wrote it: another move may share styal's data. */
const removeOwnMarker = (paths: HomePaths, journal: Journal) =>
  durably("removing the moved mark", async () => {
    let text: string;
    try {
      text = await NodeFSP.readFile(paths.marker, "utf8");
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === "ENOENT") return;
      throw cause;
    }
    const owner = decodeMarker(text);
    if (owner._tag === "None" || owner.value.stageDir !== journal.stageDir) return;
    await NodeFSP.rm(paths.marker, { force: true });
    await syncDirectory(NodePath.dirname(paths.marker));
  });

/**
 * Whether an interrupted switch is finished rather than rolled back: only once T3 Code's own
 * data has been set aside, where nothing can reach it, or the staged data is already in place.
 */
export const switchResumes = (styalHome: string, journal: Journal) => {
  if (journal.folders === undefined) return false;
  const layout = layoutOf(homePaths(styalHome, journal), journal.folders);
  return layout === "aside" || layout === "moved";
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
  | "intruder-recorded"
  | "intruder-kept"
  | "moved-out"
  | "set-aside-returned"
  | "marker-removed"
  | "service-resumed";

/**
 * Locks T3 Code out of both folders, counts T3 Code's threads under its lock, records the folders,
 * marks styal's home, and renames until T3 Code's `userdata` is the staged one. A resumed switch
 * (see `switchResumes`) checks the staged files again first. Anything unexpected at T3 Code's
 * `userdata` between the renames is refused, never moved.
 */
export const switchIn = Effect.fn("moveToT3.switchIn")(function* (input: {
  readonly styalHome: string;
  readonly journal: Journal;
  readonly platform: NodeJS.Platform;
  readonly setAsideT3Data: boolean;
  /** Refuses while T3 Code's service could start T3 Code or restore a backup. */
  readonly checkT3: Effect.Effect<void, MoveToT3Refusal>;
  readonly step: StepHook;
  readonly openFiles?: OpenFileProbe;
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
    const t3Device = deviceOf(journal.t3Home);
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
      await syncTree(paths.staged);
      const complete = await NodeFSP.open(
        NodePath.join(journal.stageDir, STAGE_COMPLETE_FILE),
        "r+",
      );
      try {
        await complete.sync();
      } finally {
        await complete.close();
      }
      await replaceFileDurably(
        NodePath.join(journal.stageDir, MANIFEST_FILE),
        JSON.stringify(manifestOf(paths.staged)),
      );
      for (const dir of [NodePath.dirname(journal.stageDir), journal.t3Home])
        await syncDirectory(dir);
    });
    // From here until this run ends, T3 Code cannot start on either folder.
    const original = NodeFS.existsSync(paths.dest)
      ? yield* lockFolder(paths.dest, input.platform)
      : null;
    if ((yield* lockFolder(paths.staged, input.platform)) !== staged)
      return yield* refuse(`The staged data at ${paths.staged} was replaced.`, [
        "Switch: staged data replaced",
      ]);
    yield* input.checkT3;
    holds = yield* checkExistingT3Data(journal.t3Home, input.setAsideT3Data);
    const folders = {
      staged,
      original,
      setAside: paths.setAside,
      consented: input.setAsideT3Data,
    };
    // Marked first, so styal cannot reopen its home once a switch may resume.
    yield* writeMarker(paths, journal, folders);
    yield* input.step("marker-written");
    journal = { ...journal, phase: "switching", folders };
    yield* writeJournal(input.styalHome, journal);
    yield* input.step("switch-journaled");
  } else {
    if (!switchResumes(input.styalHome, journal))
      return yield* unknownLayout(paths, journal.folders);
    if (identity(paths.staged) !== undefined) {
      yield* verifyManifest(journal.stageDir, paths.staged);
      yield* verifyStage(journal.stageDir);
    }
    yield* writeMarker(paths, journal, journal.folders);
    for (const folder of [paths.staged, paths.setAside, paths.dest])
      if (identity(folder) !== undefined) yield* lockFolder(folder, input.platform);
    yield* input.checkT3;
  }
  const folders = journal.folders!;
  const probe = input.openFiles ?? defaultOpenFileProbe;
  for (;;) {
    const layout = layoutOf(paths, folders);
    if (layout === "moved") break;
    if (layout === "intruder")
      return yield* refuse(
        `T3 Code started on ${journal.t3Home} while the move was switching, so nothing more was switched and the move rolls back. If T3 Code is still open, quit it, then run \`styal move-to-t3 --undo\`.`,
        ["Switch: T3 Code started mid-switch"],
      );
    if (layout === undefined) return yield* unknownLayout(paths, folders);
    if (layout === "before" && folders.original !== null) {
      yield* renameFolder(paths.dest, paths.setAside, input.platform);
      yield* input.step("set-aside");
    } else {
      yield* refuseHeldOutside(
        paths,
        journal,
        input.platform,
        probe,
        "run `styal move-to-t3` again",
      );
      // Counted again where nothing can reach it: on Windows T3 Code could write after the count.
      if (folders.original !== null)
        yield* consentFor(paths.setAside, paths.dest, folders.consented).pipe(
          Effect.tapError(() =>
            renameFolder(paths.setAside, paths.dest, input.platform).pipe(Effect.ignore),
          ),
        );
      yield* renameFolder(paths.staged, paths.dest, input.platform);
      yield* input.step("moved-in");
    }
  }
  journal = { ...journal, phase: "moved" };
  yield* writeJournal(input.styalHome, journal);
  return { journal, holds };
}, Effect.scoped);

/**
 * Renames back until T3 Code's own data is where it was and the moved data is in its staging
 * folder, removes the mark, and restores styal's service. Safe to repeat from any point. Each
 * folder is locked before it leaves or enters T3 Code's `userdata`; a `userdata` T3 Code created
 * meanwhile is set aside under its own name once it is not running.
 */
export const switchOut = Effect.fn("moveToT3.switchOut")(function* (input: {
  readonly styalHome: string;
  readonly journal: Journal;
  readonly platform: NodeJS.Platform;
  readonly checkT3: Effect.Effect<void, MoveToT3Refusal>;
  readonly resumeService: Effect.Effect<void, MoveToT3Refusal>;
  readonly step: StepHook;
  readonly openFiles?: OpenFileProbe;
}) {
  const paths = homePaths(input.styalHome, input.journal);
  let journal = input.journal;
  if (journal.folders !== undefined) {
    const folders = journal.folders;
    const layout = layoutOf(paths, folders);
    if (layout === undefined) return yield* unknownLayout(paths, folders);
    const locked = new Set<string>();
    const lock = Effect.fn("moveToT3.switchOut.lock")(function* (folder: string) {
      const found = identity(folder);
      if (found !== undefined && !locked.has(found))
        locked.add(yield* lockFolder(folder, input.platform));
    });
    // A folder left userdata (moved data came back, or a kept one), so `before` is not "untouched".
    const cameBack =
      NodeFS.existsSync(NodePath.join(journal.stageDir, RETURNED_FILE)) ||
      (folders.appeared ?? []).length > 0;
    // Nothing was renamed yet, so nothing is, and a running T3 Code need not be quit.
    if (layout !== "before" || cameBack) {
      for (const folder of [paths.dest, paths.staged, paths.setAside]) yield* lock(folder);
      yield* input.checkT3;
    }
    if (journal.phase !== "undoing") {
      journal = { ...journal, phase: "undoing" };
      yield* writeJournal(input.styalHome, journal);
      yield* input.step("undo-journaled");
    }
    const probe = input.openFiles ?? defaultOpenFileProbe;
    const next = "run `styal move-to-t3 --undo` again";
    for (;;) {
      const current = layoutOf(paths, folders);
      if (current === undefined) return yield* unknownLayout(paths, folders);
      if (current === "before") break;
      if (current === "intruder") {
        yield* lock(paths.dest);
        // Left in place while anything has it open: moving it would part a process from its lock.
        const why = heldBecause(paths.dest, input.platform, probe);
        if (why !== undefined)
          return yield* refuse(
            `${paths.dest} appeared while the move ran, and ${why}, so it is left as it is${folders.original === null ? "" : `; T3 Code's earlier data stays set aside, untouched, in ${paths.setAside}`}. This is usually T3 Code starting. Quit T3 Code, then ${next}.`,
            ["Switch: a program holds a folder that appeared"],
          );
        const id = identity(paths.dest)!;
        // A retry after a kill reuses the name it recorded before.
        const recorded = journal.folders?.appeared?.find((kept) => kept.id === id);
        const kept = recorded ?? { path: freeAppearedName(paths.appeared), id };
        if (recorded === undefined) {
          journal = {
            ...journal,
            folders: { ...folders, appeared: [...(journal.folders?.appeared ?? []), kept] },
          };
          yield* writeJournal(input.styalHome, journal);
        }
        yield* input.step("intruder-recorded");
        yield* renameFolder(paths.dest, kept.path, input.platform);
        yield* input.step("intruder-kept");
      } else if (current === "moved") {
        // Recorded first, so the staging folder never holds T3 Code's work unlabelled.
        yield* durably("labelling the data coming back", () =>
          replaceFileDurably(
            NodePath.join(journal.stageDir, RETURNED_FILE),
            JSON.stringify(
              {
                userdata: paths.staged,
                from: paths.dest,
                note: "T3 Code's data while the move was in place, put back by undoing the move. It may hold work done in T3 Code after the move.",
              },
              null,
              2,
            ) + "\n",
          ),
        );
        yield* renameFolder(paths.dest, paths.staged, input.platform);
        yield* input.step("moved-out");
      } else {
        yield* refuseHeldOutside(paths, journal, input.platform, probe, next);
        yield* renameFolder(paths.setAside, paths.dest, input.platform);
        yield* input.step("set-aside-returned");
      }
    }
    // Undo leaves userdata empty when T3 Code had none: nothing that left it may be held either.
    if ((layout !== "before" || cameBack) && folders.original === null)
      yield* refuseHeldOutside(paths, journal, input.platform, probe, next);
  }
  yield* removeOwnMarker(paths, journal);
  yield* input.step("marker-removed");
  // Another move, through another styal home linked to the same data, moved it meanwhile. The
  // journal keeps this home's service as it was until that move is undone and this runs again.
  const movedByAnother = markedBy(paths.marker) !== undefined;
  if (movedByAnother && journal.service !== null)
    return yield* refuse(
      `Another \`styal move-to-t3\`, run from another styal home linked to the same data, moved it meanwhile, so styal's background service stays off. Undo that move from the styal home it was run from, then run \`styal move-to-t3 --undo\` here to turn this home's service back on.`,
      ["Another move holds this data"],
    );
  const serviceResumed = journal.service !== null && !movedByAnother;
  if (serviceResumed) {
    yield* input.resumeService;
    yield* input.step("service-resumed");
  }
  yield* removeFile("removing its journal", paths.journal);
  return { serviceResumed, movedByAnother };
}, Effect.scoped);

/** In styal's `userdata`: one move at a time of that data, from whichever styal home links to it. */
const SOURCE_MOVER_LOCK_FILE = "move-to-t3.mover.lock";

export const holdSourceMoverLock = (stateDir: string) =>
  holdLockFile(NodePath.join(stateDir, SOURCE_MOVER_LOCK_FILE), () =>
    refuse(
      `Another \`styal move-to-t3\` is moving the data in ${stateDir}, from this or another styal home linked to it. Nothing changed.`,
      ["Another move of this data is running"],
    ),
  );

/** Proves no styal command has styal's database open, and keeps one from opening it, until the scope closes. */
export const holdSourceFence = (stateDir: string) =>
  holdLockFile(NodePath.join(stateDir, MOVE_FENCE_FILE), () =>
    refuse(
      `A styal command is still using the data in ${stateDir}. Wait for it to finish, then retry.`,
      ["A styal command is using styal's data"],
    ),
  );
