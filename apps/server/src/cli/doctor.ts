import { DATABASE_COMPACTION_RECOMMENDED_BYTES } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import { Command, Flag, GlobalFlag, Prompt } from "effect/cli";

import * as BootService from "../cloud/bootService.ts";
import { eventPruningEnabled } from "../config.ts";
import { refuseMovedHome } from "../moveToT3/marker.ts";
import * as DatabaseMaintenance from "../persistence/DatabaseMaintenance.ts";
import * as ServerOwnership from "../serverOwnership.ts";
import { isProcessAlive, readPersistedServerRuntimeState } from "../serverRuntimeState.ts";
import { projectLocationFlags, resolveCliAuthConfig } from "./config.ts";
import * as CliService from "./service.ts";

const formatBytes = (bytes: number) =>
  bytes >= 1024 ** 3
    ? `${(bytes / 1024 ** 3).toFixed(2)} GiB`
    : bytes >= 1024 ** 2
      ? `${(bytes / 1024 ** 2).toFixed(1)} MiB`
      : `${Math.ceil(bytes / 1024)} KiB`;

// Off until the V1 history backfill ships: state.sqlite still holds history the import skips.
const OFFER_LEGACY_DATABASE_REMOVAL = false;

const formatElapsed = (nanos: bigint) => {
  const seconds = Number(nanos / 1_000_000_000n);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
};

const COMPACT_STEP_LABELS: Record<DatabaseMaintenance.DatabaseCompactStep, string> = {
  "prune-events": "Removing superseded events",
  vacuum: "Rewriting the database file",
  "rebuild-search": "Rebuilding the search index",
  checkpoint: "Flushing the write-ahead log",
};

// Holding the server lock refuses a server launched mid-repair, such as one started over SSH.
// Lock only: acquireServerOwnership would also refuse the older service doctor just stopped.
const lockServerHome = Effect.fn("runDoctor.lockServerHome")(function* (paths: {
  readonly dbPath: string;
  readonly serverRuntimeStatePath: string;
}) {
  yield* ServerOwnership.holdServerOwnershipLock(paths.serverRuntimeStatePath).pipe(
    Effect.catchTags({
      ServerAlreadyRunningError: Effect.fn("runDoctor.nameServerHolder")(function* (cause) {
        const owner = yield* readPersistedServerRuntimeState(paths.serverRuntimeStatePath).pipe(
          Effect.map(Option.filter((state) => isProcessAlive(state.pid))),
          Effect.orElseSucceed(() => Option.none()),
        );
        return yield* new DatabaseMaintenance.DatabaseInUseError({
          path: paths.dbPath,
          cause,
          ...(Option.isSome(owner) && {
            pid: owner.value.pid,
            serviceManaged: owner.value.serviceManaged === true,
          }),
        });
      }),
    }),
  );
});

export const runDoctor = Effect.fn("runDoctor")(function* (
  paths: { readonly dbPath: string; readonly serverRuntimeStatePath: string },
  options: { readonly fix: boolean; readonly dryRun: boolean; readonly interactive?: boolean },
) {
  const databasePath = paths.dbPath;
  const maintenance = yield* DatabaseMaintenance.DatabaseMaintenance;
  const status = yield* maintenance.inspect(databasePath);
  if (status.pruningRecoveryWarning !== undefined)
    yield* Console.log(`Warning: ${status.pruningRecoveryWarning}`);
  yield* Console.log(
    `Database: ${formatBytes(status.databaseBytes)}, ${formatBytes(status.reclaimableBytes)} reclaimable.`,
  );
  if (status.legacyDatabaseBytes !== null) {
    yield* Console.log(
      `Database from 0.1.0 or earlier: ${formatBytes(status.legacyDatabaseBytes)}, kept for going back to 0.1.0 and for old history not imported yet.`,
    );
  }
  const repairs = [
    ...(status.incrementalVacuumEnabled && status.reclaimableBytes === 0
      ? []
      : [
          {
            id: "database" as const,
            title: "Reclaim database space",
            description: `${
              status.incrementalVacuumEnabled
                ? "Returns unused space to disk."
                : "Returns unused space to disk and turns on automatic shrinking."
            }\n  Rewrites the whole ${formatBytes(status.databaseBytes)} database, which can take more than an hour on a large database or slow disk.\n  Pauses the background service, if installed, while it runs and may need temporary disk space.`,
            recommended:
              !status.incrementalVacuumEnabled ||
              status.reclaimableBytes >= DATABASE_COMPACTION_RECOMMENDED_BYTES,
          },
        ]),
    ...(!OFFER_LEGACY_DATABASE_REMOVAL || status.legacyDatabaseBytes === null
      ? []
      : [
          {
            id: "legacy" as const,
            title: "Delete the database from 0.1.0 or earlier",
            description: `Frees ${formatBytes(status.legacyDatabaseBytes)}. Your threads and settings are already in the current database, but some old history, such as proposed plans and drafts, is only in this one.\n  Warning: after this, that old history is gone, and styal 0.1.0 or earlier starts with no threads or settings, so you can no longer go back to 0.1.0.`,
            recommended: false,
          },
        ]),
  ];
  if (repairs.length === 0) {
    yield* Console.log("Nothing to repair.");
    return;
  }
  for (const repair of repairs) {
    yield* Console.log(
      `\n${repair.title}${repair.recommended ? " (recommended)" : ""}\n  ${repair.description}`,
    );
  }
  if (options.dryRun) {
    yield* Console.log("\nDry run: nothing changed.");
    return;
  }
  const interactive = options.interactive ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
  if (!options.fix && !interactive) {
    yield* Console.log(
      "\nRun in a terminal to choose repairs, or pass --fix for the recommended ones.",
    );
    return;
  }
  const selected = options.fix
    ? repairs.filter((repair) => repair.recommended).map((repair) => repair.id)
    : yield* Prompt.run(
        Prompt.MultiSelect({
          message: "Choose repairs to run",
          choices: repairs.map((repair) => ({
            title: repair.title + (repair.recommended ? " (recommended)" : ""),
            value: repair.id,
            selected: repair.recommended,
          })),
        }),
      ).pipe(Effect.catchTags({ QuitError: () => Effect.succeed([]) }));
  if (selected.length === 0) {
    yield* Console.log(
      options.fix
        ? "No recommended repairs; nothing changed."
        : "No repairs selected; nothing changed.",
    );
    return;
  }
  if (selected.includes("database")) {
    const service = yield* BootService.BootService;
    yield* Console.log("\nReclaiming database space. Each step is shown as it starts.");
    const path = yield* Path.Path;
    const { entries } = yield* CliService.readServiceEnv(path.dirname(path.dirname(databasePath)));
    const pruningFlag = entries.T3CODE_EVENT_PRUNING;
    const pruningConfig = ConfigProvider.layerAdd(
      ConfigProvider.fromEnv({
        env: pruningFlag === undefined ? {} : { T3CODE_EVENT_PRUNING: pruningFlag },
      }),
      { asPrimary: true },
    );
    const pruning = yield* eventPruningEnabled.pipe(Effect.provide(pruningConfig));
    const startedAt = yield* Clock.monotonicTimeNanos;
    const reportStep = (step: DatabaseMaintenance.DatabaseCompactStep) =>
      step === "prune-events" && !pruning
        ? Effect.void
        : Clock.monotonicTimeNanos.pipe(
            Effect.flatMap((now) =>
              Console.log(`  [${formatElapsed(now - startedAt)}] ${COMPACT_STEP_LABELS[step]}`),
            ),
          );
    // Report the repair before restarting, which can fail independently.
    yield* service.withStopped(
      lockServerHome(paths).pipe(
        Effect.andThen(
          maintenance.compact(databasePath, reportStep).pipe(Effect.provide(pruningConfig)),
        ),
        Effect.tap((result) =>
          Clock.monotonicTimeNanos.pipe(
            Effect.flatMap((now) =>
              Console.log(
                `Done in ${formatElapsed(now - startedAt)}: ${formatBytes(result.beforeBytes)} -> ${formatBytes(result.afterBytes)}${pruning ? `, ${result.deletedEventCount} superseded events removed` : ""}.`,
              ),
            ),
          ),
        ),
        Effect.scoped,
      ),
    );
  }
  if (selected.includes("legacy")) {
    // Only 0.1.0 and earlier servers use this file; removal refuses while they hold it open.
    yield* maintenance.removeLegacyDatabase(databasePath);
    yield* Console.log("\nDeleted the database from 0.1.0 or earlier.");
  }
});

export const doctorCommand = Command.make("doctor", {
  ...projectLocationFlags,
  fix: Flag.Boolean("fix").pipe(
    Flag.withDescription("Apply the recommended repairs without prompting."),
    Flag.withDefault(false),
  ),
  dryRun: Flag.Boolean("dry-run").pipe(
    Flag.withDescription("Show the repairs without changing anything, even with --fix."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(
    "Inspect this styal data directory and repair it. Pauses and restarts the background service as needed.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const logLevel = yield* GlobalFlag.LogLevel;
      const config = yield* resolveCliAuthConfig(flags, logLevel);
      // Doctor opens and rewrites the database itself, outside the persistence layer.
      yield* refuseMovedHome(config.stateDir);
      yield* runDoctor(config, { fix: flags.fix, dryRun: flags.dryRun }).pipe(
        Effect.provide(Layer.merge(DatabaseMaintenance.layer, CliService.layer(config))),
      );
    }),
  ),
);
