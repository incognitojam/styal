// @effect-diagnostics nodeBuiltinImport:off - The ownership lock is a native SQLite handle held for the server's lifetime.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { SERVER_EXIT_CODE_STATE_DIR_OWNED } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";

import {
  BOOT_SERVICE_LAUNCHD_LABEL,
  BOOT_SERVICE_PLIST_FILE,
  BOOT_SERVICE_UNIT_FILE,
  bootServiceBaseDirOf,
} from "./cloud/bootService.ts";
import { ServiceLauncherHostProcess } from "./cloud/serviceLauncherClient.ts";
import {
  decodeServiceLauncherContext,
  SERVICE_BACKUP_CLAIM_FILE,
  SERVICE_LAUNCHER_CONTEXT_ENV,
  SERVICE_RESTART_PENDING_FILE,
  SERVICE_STATE_FILE,
  compareExactServiceVersions,
  serviceStateActiveVersion,
} from "./cloud/serviceProtocol.ts";
import {
  legacyOwnerStartedBeforeRecord,
  legacyOwnerStartTimeCommand,
} from "./legacyServerOwner.ts";
import { refuseMovedHome } from "./moveToT3/marker.ts";
import * as ProcessRunner from "./processRunner.ts";
import {
  clearPersistedServerRuntimeState,
  isProcessAlive,
  persistServerRuntimeState,
  readPersistedServerRuntimeState,
  type PersistedServerRuntimeState,
} from "./serverRuntimeState.ts";

export class ServerAlreadyRunningError extends Schema.TaggedError<ServerAlreadyRunningError>()(
  "ServerAlreadyRunningError",
  { stateDir: Schema.String },
) {
  // Distinct exit codes let supervisors stop restarting an already-owned server.
  override readonly [Runtime.errorExitCode] = SERVER_EXIT_CODE_STATE_DIR_OWNED;

  override get message(): string {
    return `A styal server already owns ${this.stateDir}. Stop that server, or use a separate styal home and pair with it, then retry. No server was stopped. server-owner.sqlite is the ownership lock; do not delete it while a server is running.`;
  }
}

export class OlderBootServiceError extends Schema.TaggedError<OlderBootServiceError>()(
  "OlderBootServiceError",
  { baseDir: Schema.String },
) {
  override readonly [Runtime.errorExitCode] = SERVER_EXIT_CODE_STATE_DIR_OWNED;

  override get message(): string {
    return `A styal background service set up for ${this.baseDir} may still run a release without the ownership lock. On that machine, try \`styal update\` and let it restart (or run \`styal service restart\` if the update is already installed). If the older launcher cannot update, run \`styal service uninstall\`, then reinstall with \`styal service install\` from a current CLI. You can also leave the service uninstalled. Pass \`--base-dir ${this.baseDir}\` to each command, and use \`npx @styal/cli@nightly\` if \`styal\` is not installed or is outdated. Then retry. No server was stopped.`;
  }
}

export class OwnershipLockMissingError extends Schema.TaggedError<OwnershipLockMissingError>()(
  "OwnershipLockMissingError",
  { stateDir: Schema.String },
) {
  override get message(): string {
    return `server-owner.sqlite is missing from ${this.stateDir}, so nothing proves that no styal server uses it. Every styal release that can open this database creates that file when it starts. A home assembled from a database copy, such as a rehearsal, needs an empty server-owner.sqlite in that folder.`;
  }
}

export class ServerOwnershipError extends Schema.TaggedError<ServerOwnershipError>()(
  "ServerOwnershipError",
  { stateDir: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not acquire server ownership of ${this.stateDir}.`;
  }
}

export class ServiceBackupClaimError extends Schema.TaggedError<ServiceBackupClaimError>()(
  "ServiceBackupClaimError",
  { path: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not remove ${this.path}. While it remains, a failed styal service update may restore its database backup over changes made now, so styal stopped before opening the database. Remove that file, then retry.`;
  }
}

const isSqliteBusy = (cause: unknown) =>
  cause instanceof Error &&
  (("errcode" in cause && cause.errcode === 5) ||
    ("code" in cause && cause.code === "SQLITE_BUSY"));

// Pre-lock servers publish only runtime state; require start-time proof of PID reuse before treating it as stale.
const legacyOwnerIsLive = Effect.fn("legacyOwnerIsLive")(function* (
  state: PersistedServerRuntimeState,
) {
  if (!isProcessAlive(state.pid)) return false;
  const recordedAt = Date.parse(state.startedAt);
  if (!Number.isFinite(recordedAt)) return true;
  const platform = yield* HostProcess.Platform;
  const runner = yield* ProcessRunner.ProcessRunner;
  const result = yield* runner
    .run({
      ...legacyOwnerStartTimeCommand(state.pid, platform),
      timeout: Duration.seconds(2),
      maxOutputBytes: 16_384,
    })
    .pipe(Effect.option);
  return legacyOwnerStartedBeforeRecord(
    Option.isSome(result) && result.value.code === 0 ? result.value.stdout : undefined,
    recordedAt,
    platform,
  );
});

const FIRST_LOCK_AWARE_SERVICE_VERSION = "0.1.1-nightly.20261023.894";

// Pre-lock services become invisible when another server replaces their runtime
// record. Unreadable configuration or an unavailable manager allows startup.
const olderBootServiceHome = Effect.fn("olderBootServiceHome")(
  function* (stateDir: string) {
    if (
      (yield* ServiceLauncherHostProcess).connected &&
      (yield* HostProcess.Environment)[SERVICE_LAUNCHER_CONTEXT_ENV] !== undefined
    ) {
      return undefined;
    }
    const platform = yield* HostProcess.Platform;
    const uid = yield* HostProcess.UserId;
    if (platform !== "linux" && (platform !== "darwin" || uid === undefined)) return undefined;

    const homeDir = yield* HostProcess.HomeDirectory;
    const fs = yield* FileSystem.FileSystem;
    const runner = yield* ProcessRunner.ProcessRunner;
    const unitPath =
      platform === "darwin"
        ? NodePath.join(homeDir, "Library", "LaunchAgents", BOOT_SERVICE_PLIST_FILE)
        : NodePath.join(homeDir, ".config", "systemd", "user", BOOT_SERVICE_UNIT_FILE);
    const baseDir = bootServiceBaseDirOf(yield* fs.readFileString(unitPath));
    if (
      baseDir === undefined ||
      (yield* fs.realPath(NodePath.join(baseDir, "userdata"))) !== (yield* fs.realPath(stateDir))
    ) {
      return undefined;
    }
    const runtimeDir = NodePath.join(baseDir, "runtime");
    const version = serviceStateActiveVersion(
      yield* fs.readFileString(NodePath.join(runtimeDir, SERVICE_STATE_FILE)),
    );
    if (version === undefined) return undefined;
    const run = (command: string, args: ReadonlyArray<string>) =>
      runner.run({ command, args, timeout: Duration.seconds(5), maxOutputBytes: 65_536 });
    let loaded: boolean;
    if (platform === "darwin") {
      loaded =
        (yield* run("launchctl", ["print", `gui/${uid}/${BOOT_SERVICE_LAUNCHD_LABEL}`])).code === 0;
      if (!loaded) {
        const disabled = yield* run("launchctl", ["print-disabled", `gui/${uid}`]);
        // Older macOS versions print `true` instead of `disabled`.
        if (
          disabled.code !== 0 ||
          disabled.stdout.includes(`"${BOOT_SERVICE_LAUNCHD_LABEL}" => disabled`) ||
          disabled.stdout.includes(`"${BOOT_SERVICE_LAUNCHD_LABEL}" => true`)
        )
          return undefined;
      }
    } else {
      const active = yield* run("systemctl", ["--user", "is-active", BOOT_SERVICE_UNIT_FILE]);
      // A unit waiting out its Restart= delay is activating, with exit code 3.
      loaded = active.code === 0 || (active.code === 3 && active.stdout.trim() === "activating");
      if (!loaded) {
        const enabled = yield* run("systemctl", ["--user", "is-enabled", BOOT_SERVICE_UNIT_FILE]);
        if (enabled.code !== 0 || enabled.stdout.trim() !== "enabled") return undefined;
      }
    }
    // A deferred update names the staged runtime, not the loaded service's runtime.
    if (loaded && (yield* fs.exists(NodePath.join(runtimeDir, SERVICE_RESTART_PENDING_FILE)))) {
      return baseDir;
    }
    // styal nightly 0.1.1-nightly.20261023.894 shipped the ownership lock; stable
    // 0.1.0 predates it. Older runtimes expose no capability marker.
    return compareExactServiceVersions(version, FIRST_LOCK_AWARE_SERVICE_VERSION) < 0
      ? baseDir
      : undefined;
  },
  Effect.orElseSucceed(() => undefined),
);

const ownershipLockPath = (stateDir: string) => NodePath.join(stateDir, "server-owner.sqlite");

// Holding the lock, once nothing can refuse the start and before the database opens: a service
// update's backup no longer covers what this process writes.
const clearServiceBackupClaim = (stateDir: string, trialUpdateId?: string) => {
  const claimPath = NodePath.join(stateDir, SERVICE_BACKUP_CLAIM_FILE);
  return Effect.try({
    try: () => {
      let claim: string;
      try {
        claim = NodeFS.readFileSync(claimPath, "utf8");
      } catch (cause) {
        if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return;
        throw cause;
      }
      if (claim === trialUpdateId) return;
      NodeFS.rmSync(claimPath, { force: true });
      const directory = NodeFS.openSync(stateDir, "r");
      try {
        NodeFS.fsyncSync(directory);
      } catch (cause) {
        // Windows refuses to flush a directory; NTFS journals the removal itself.
        if (!(cause instanceof Error && "code" in cause && cause.code === "EPERM")) throw cause;
      } finally {
        NodeFS.closeSync(directory);
      }
    },
    catch: (cause) => new ServiceBackupClaimError({ path: claimPath, cause }),
  });
};

/**
 * The lock is an exclusive transaction on `server-owner.sqlite`, which never
 * holds data and must never be unlinked: the OS releases it when the process
 * exits, even on SIGKILL, so a crashed owner never blocks the next start.
 */
const openOwnershipLock = (stateDir: string) =>
  Effect.try({
    try: () => {
      const lockPath = ownershipLockPath(stateDir);
      NodeFS.mkdirSync(stateDir, { recursive: true });
      let before = NodeFS.statSync(lockPath, { bigint: true, throwIfNoEntry: false });
      if (before === undefined) {
        NodeFS.closeSync(NodeFS.openSync(lockPath, "a", 0o644));
        before = NodeFS.statSync(lockPath, { bigint: true });
      }
      const db = new NodeSqlite.DatabaseSync(lockPath);
      try {
        // An idle service launcher probes this lock for a moment; wait out that probe.
        db.exec("PRAGMA busy_timeout = 250; BEGIN EXCLUSIVE;");
        const identity = NodeFS.statSync(lockPath, { bigint: true });
        return {
          db,
          identity,
          replacedDuringAcquire: before.dev !== identity.dev || before.ino !== identity.ino,
        };
      } catch (cause) {
        db.close();
        throw cause;
      }
    },
    catch: (cause) =>
      isSqliteBusy(cause)
        ? new ServerAlreadyRunningError({ stateDir })
        : new ServerOwnershipError({ stateDir, cause }),
  });

// Servers from before the lock hold none, so the lock alone cannot prove they are stopped.
const refuseOwnersWithoutLock = Effect.fn("refuseOwnersWithoutLock")(function* (statePath: string) {
  const stateDir = NodePath.dirname(statePath);
  const previous = yield* readPersistedServerRuntimeState(statePath).pipe(
    Effect.orElseSucceed(() => Option.none<PersistedServerRuntimeState>()),
  );
  if (
    Option.isSome(previous) &&
    previous.value.ownerId === undefined &&
    (yield* legacyOwnerIsLive(previous.value))
  ) {
    return yield* new ServerAlreadyRunningError({ stateDir });
  }
  const olderServiceHome = yield* olderBootServiceHome(stateDir);
  if (olderServiceHome !== undefined) {
    return yield* new OlderBootServiceError({ baseDir: olderServiceHome });
  }
});

/**
 * Proves no styal server uses a home and keeps one from starting until the scope closes, without
 * writing to the home: the lock file must already exist and must not be replaced while acquired.
 */
export const holdStoppedHomeLock = Effect.fn("holdStoppedHomeLock")(function* (statePath: string) {
  const stateDir = NodePath.dirname(statePath);
  if (!NodeFS.existsSync(ownershipLockPath(stateDir))) {
    return yield* new OwnershipLockMissingError({ stateDir });
  }
  const lock = yield* Effect.acquireRelease(openOwnershipLock(stateDir), ({ db }) =>
    Effect.sync(() => db.close()),
  );
  if (lock.replacedDuringAcquire) {
    return yield* new ServerOwnershipError({ stateDir, cause: "server-owner.sqlite was replaced" });
  }
  yield* refuseOwnersWithoutLock(statePath);
});

/** Hold only the ownership lock until the scope closes, without claiming the runtime state. */
export const holdServerOwnershipLock = Effect.fn("holdServerOwnershipLock")(function* (
  statePath: string,
) {
  const stateDir = NodePath.dirname(statePath);
  yield* Effect.acquireRelease(openOwnershipLock(stateDir), ({ db }) =>
    Effect.sync(() => db.close()),
  );
  // Under the lock: a repair that waited at a prompt while the home was moved stops here.
  yield* refuseMovedHome(stateDir);
  yield* clearServiceBackupClaim(stateDir);
});

/** Hold an exclusive lock on the state directory until the scope closes. */
export const acquireServerOwnership = Effect.fn("acquireServerOwnership")(function* (
  statePath: string,
) {
  const stateDir = NodePath.dirname(statePath);
  const random = yield* SecureRandom.SecureRandom;
  const ownerId = yield* random
    .uuidV4()
    .pipe(Effect.mapError((cause) => new ServerOwnershipError({ stateDir, cause })));
  const lockPath = ownershipLockPath(stateDir);
  // IPC channels are not inherited; without one, launcher context belongs to an ancestor.
  const launcherContext = (yield* ServiceLauncherHostProcess).connected
    ? decodeServiceLauncherContext(
        (yield* HostProcess.Environment)[SERVICE_LAUNCHER_CONTEXT_ENV] ?? "",
      )
    : undefined;
  const trialUpdateId =
    launcherContext?.update?.status === "pending" ? launcherContext.update.id : undefined;
  const lock = yield* Effect.acquireRelease(openOwnershipLock(stateDir), ({ db }) =>
    readPersistedServerRuntimeState(statePath).pipe(
      Effect.flatMap((state) =>
        Option.isSome(state) && state.value.ownerId === ownerId
          ? clearPersistedServerRuntimeState(statePath)
          : Effect.void,
      ),
      Effect.ignore({ log: true }),
      Effect.ensuring(Effect.sync(() => db.close())),
    ),
  );

  yield* refuseOwnersWithoutLock(statePath);
  yield* clearServiceBackupClaim(stateDir, trialUpdateId);

  yield* Effect.gen(function* () {
    let lost = lock.replacedDuringAcquire;
    let statWarningLogged = false;
    while (!lost) {
      yield* Effect.sleep("5 seconds");
      // Closing another descriptor for this inode releases SQLite's POSIX locks. Stat by path only.
      const current = yield* Effect.sync(() => {
        try {
          return NodeFS.statSync(lockPath, { bigint: true, throwIfNoEntry: false });
        } catch (cause) {
          return cause instanceof Error && "code" in cause ? String(cause.code) : "unknown";
        }
      });
      if (typeof current === "string") {
        if (!statWarningLogged) {
          yield* Effect.logWarning(
            `Cannot check server ownership lock at ${lockPath} (${current}).`,
          );
          statWarningLogged = true;
        }
        continue;
      }
      statWarningLogged = false;
      lost =
        current === undefined ||
        current.dev !== lock.identity.dev ||
        current.ino !== lock.identity.ino;
    }
    yield* Effect.logError(
      `Server ownership lock at ${lockPath} was deleted or replaced. Another server may now share this styal home. Stop any other server using this home, then restart this server. Do not delete server-owner.sqlite while a server is running.`,
    );
  }).pipe(Effect.forkScoped);

  return {
    publish: (state: PersistedServerRuntimeState) =>
      persistServerRuntimeState({ path: statePath, state: { ...state, ownerId } }),
  };
});
