// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { cliArchivePlatformKey } from "@t3tools/shared/cliRelease";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { BOOT_SERVICE_UNIT_ENV } from "@t3tools/shared/serverOwnedEnvironment";
import * as Cause from "effect/Cause";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";
import { FetchHttpClient } from "effect/http";

import packageJson from "../../package.json" with { type: "json" };
import * as BootService from "../cloud/bootService.ts";
import { isInside } from "../moveToT3/convert.ts";
import {
  STOCK_ENGINE_ASSETS,
  STOCK_ENGINE_SOURCES,
  type StockEngineAsset,
  obtainStockEngine,
} from "../moveToT3/engine.ts";
import { findStockManagedPolicy, firstBootStock } from "../moveToT3/firstBoot.ts";
import { MOVED_MARKER_FILE } from "../moveToT3/marker.ts";
import { MoveToT3Failed, MoveToT3Refusal } from "../moveToT3/refusal.ts";
import { stageMoveToT3 } from "../moveToT3/stage.ts";
import {
  type Journal,
  type OpenFileProbe,
  type StepHook,
  checkExistingT3Data,
  createJournal,
  holdMoverLock,
  holdSourceFence,
  holdSourceMoverLock,
  homeIdentity,
  homePaths,
  lockFolder,
  markedBy,
  readJournal,
  refuseUpdateTrial,
  switchIn,
  switchOut,
  switchResumes,
  verifyStage,
} from "../moveToT3/switch.ts";
import { refuseT3Service } from "../moveToT3/t3Service.ts";
import { expandHomePath, resolveBaseDir } from "../os-jank.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerOwnership from "../serverOwnership.ts";
import { baseDirFlag } from "./config.ts";

const isRefusal = Schema.is(MoveToT3Refusal);

/** Where stock T3 Code v0.1.14 reads a managed policy from. */
const t3PolicyLocation = (platform: NodeJS.Platform) =>
  platform === "darwin"
    ? "/Library/Application Support/T3Code/policy.json or a configuration profile for com.t3tools.t3code"
    : platform === "win32"
      ? "C:\\Program Files\\T3Code\\policy.json or the registry key HKLM\\SOFTWARE\\Policies\\T3Tools\\T3Code"
      : "/etc/t3code/policy.json";
const refusal = (detail: string) => new MoveToT3Refusal({ detail, report: [detail] });

type ObtainEngine = (
  cacheDir: string,
  asset: StockEngineAsset,
) => ReturnType<typeof obtainStockEngine>;

const resolveHomes = Effect.fn("cli.moveToT3.resolveHomes")(function* (input: {
  readonly baseDir: Option.Option<string>;
  readonly t3Home: Option.Option<string>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const homeDir = yield* HostProcess.HomeDirectory;
  const environment = yield* HostProcess.Environment;
  const styalHome = yield* resolveBaseDir(
    Option.getOrUndefined(input.baseDir) ?? environment.STYAL_HOME,
  );
  const t3Home = Option.isSome(input.t3Home)
    ? path.resolve(yield* expandHomePath(input.t3Home.value))
    : path.join(homeDir, ".t3");
  const stateDir = path.join(styalHome, "userdata");
  if (!(yield* fs.exists(stateDir)))
    return yield* refusal(`No styal data at ${stateDir}. Pass --base-dir for another styal home.`);
  return {
    styalHome,
    t3Home,
    stateDir,
    runtimeStatePath: path.join(stateDir, "server-runtime.json"),
    moveRoot: path.join(t3Home, ".styal-move"),
    otherStyalHomes: [path.join(homeDir, ".styal"), environment.STYAL_HOME ?? ""].filter(
      (home) => home.trim().length > 0,
    ),
    environment,
    platform: yield* HostProcess.Platform,
  };
});
type Homes = Effect.Success<ReturnType<typeof resolveHomes>>;

/** Proves no styal server uses the home and keeps one from starting until the scope closes. */
const lockStyalHome = (homes: Homes) => {
  const stopped = (detail: string) =>
    Effect.fail(
      refusal(
        `${detail} Quit the styal app and stop its background service, then retry. Nothing changed.`,
      ),
    );
  return ServerOwnership.holdStoppedHomeLock(homes.runtimeStatePath).pipe(
    // Then no styal command has the database open either, and none opens it until the scope ends.
    Effect.andThen(holdSourceFence(homes.stateDir)),
    Effect.provide(ProcessRunner.layer),
    Effect.catchTags({
      ServerAlreadyRunningError: () => stopped(`styal is running on ${homes.styalHome}.`),
      OlderBootServiceError: (error) => Effect.fail(refusal(error.message)),
      OwnershipLockMissingError: (error) => Effect.fail(refusal(error.message)),
      ServerOwnershipError: (error) =>
        stopped(`Could not prove styal is stopped on ${homes.styalHome} (${String(error.cause)}).`),
    }),
  );
};

/**
 * Checks everything staging needs while styal may still run, and fetches the engine. Returns
 * staging itself, to run once styal is stopped and its lock is held.
 */
const prepareStage = Effect.fn("cli.moveToT3.prepareStage")(function* (
  homes: Homes,
  input: {
    readonly allowSettleScripts: boolean;
    readonly rehearsal: boolean;
    readonly obtainEngine: ObtainEngine;
  },
) {
  const path = yield* Path.Path;
  const { platform, styalHome, t3Home, moveRoot, otherStyalHomes } = homes;
  const platformKey = cliArchivePlatformKey(platform, yield* HostProcess.Architecture);
  if (platformKey === undefined)
    return yield* refusal(
      `T3 Code publishes no engine for ${platform} on ${yield* HostProcess.Architecture}, so the move cannot check your data. Nothing changed.`,
    );
  if ([styalHome, ...otherStyalHomes].some((home) => isInside(home, moveRoot)))
    return yield* refusal(
      `The T3 Code home ${t3Home} is inside styal's data. Choose another with --t3-home.`,
    );
  const stockPolicy = yield* findStockManagedPolicy(platform);
  if (stockPolicy !== undefined)
    return yield* new MoveToT3Refusal({
      detail: `An administrator manages T3 Code on this machine with the policy at ${stockPolicy}. T3 Code applies it whenever it starts, including the one start that checks your data, where it could turn back on what the move keeps off, such as pulling or cleaning up your repositories. Ask the administrator to remove it for the move. Nothing changed.`,
      report: ["A T3 Code managed policy applies on this machine."],
    });
  const asset = STOCK_ENGINE_ASSETS[platformKey];
  const archive = yield* input.obtainEngine(path.join(moveRoot, "engine"), asset);
  // Runs with styal's lock held.
  return Effect.fn("cli.moveToT3.stage")(function* (stageDir: string) {
    // styal applies its managed policy when it reads settings, so none of it is in settings.json.
    const policy = yield* ManagedPolicy.ManagedPolicy;
    if (policy.document !== undefined)
      return yield* new MoveToT3Refusal({
        detail: `An administrator manages styal on this machine with the policy from ${policy.path}. T3 Code ignores it and reads its own policy from ${t3PolicyLocation(platform)}. Ask the administrator to set an equivalent T3 Code policy there; the move refuses while styal's own policy applies, so they then remove it while styal is stopped. Nothing changed.`,
        report: ["A styal managed policy applies; T3 Code reads only its own."],
      });
    const staged = yield* Effect.tryPromise({
      try: () =>
        stageMoveToT3({
          styalHome,
          otherStyalHomes,
          t3Home,
          allowSettleScripts: input.allowSettleScripts,
          rehearsal: input.rehearsal,
          attempt: path.basename(stageDir),
          platform,
          // Progress for a long, mostly synchronous run that has no Effect runtime of its own.
          // @effect-diagnostics-next-line globalConsole:off
          log: (line) => console.log(line),
        }),
      catch: (cause) => (isRefusal(cause) ? cause : new MoveToT3Failed({ cause })),
      // The lock must outlive every copy; an interrupt waits for staging to stop.
    }).pipe(Effect.uninterruptible);
    const booted = yield* firstBootStock({
      stageDir: staged.stageDir,
      archive,
      asset,
      platform,
      environment: homes.environment,
      protectedValues: staged.protectedValues,
      // @effect-diagnostics-next-line globalConsole:off
      log: (line) => console.log(line),
    });
    return { ...staged, ...booted };
  });
});

const newStageDir = Effect.fn("cli.moveToT3.newStageDir")(function* (homes: Homes) {
  const path = yield* Path.Path;
  const attempt = DateTime.formatIso(yield* DateTime.now).replace(/[:.]/g, "-");
  return path.join(homes.moveRoot, attempt);
});

export const runMoveToT3Stage = Effect.fn("cli.moveToT3.stageOnly")(function* (input: {
  readonly baseDir: Option.Option<string>;
  readonly t3Home: Option.Option<string>;
  readonly allowSettleScripts: boolean;
  readonly rehearsal: boolean;
  /** Returns the verified engine archive, cached in `cacheDir`. */
  readonly obtainEngine: ObtainEngine;
}) {
  const homes = yield* resolveHomes(input);
  const refuseMoved = Effect.gen(function* () {
    if (
      (yield* readJournal(homes.styalHome)) !== undefined ||
      NodeFS.existsSync(NodePath.join(homes.stateDir, MOVED_MARKER_FILE))
    )
      return yield* refusal(
        `This styal home is being moved, or was moved, to T3 Code, so it is not staged again. To go back to styal first, run \`styal move-to-t3 --undo\`.`,
      );
  });
  yield* refuseMoved;
  // Preflight: the engine is fetched and checked while styal may still be running.
  const stage = yield* prepareStage(homes, input);
  yield* lockStyalHome(homes);
  yield* refuseMoved;
  const result = yield* stage(yield* newStageDir(homes));
  return { ...result, moveRoot: homes.moveRoot };
}, Effect.scoped);

const serviceRefusal = (doing: string) => (error: BootService.BootServiceError) =>
  refusal(`Could not ${doing} styal's background service (${error.message}).`);

/**
 * Moves the styal home to T3 Code, finishes or rolls back an interrupted move, or undoes one.
 * Every change outside the staging folder is in the journal before it is made.
 */
export const runMoveToT3 = Effect.fn("cli.moveToT3.move")(function* <E, R, SE, SR>(input: {
  readonly baseDir: Option.Option<string>;
  readonly t3Home: Option.Option<string>;
  readonly undo: boolean;
  readonly setAsideT3Data: boolean;
  /** Checks and fetches what staging needs while styal runs; the result stages into a folder. */
  readonly prepare: (
    homes: Homes,
  ) => Effect.Effect<(stageDir: string) => Effect.Effect<unknown, SE, SR>, E, R>;
  readonly step?: StepHook;
  /** Where the check for programs holding T3 Code's data looks; tests point it at fakes. */
  readonly openFiles?: OpenFileProbe;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const service = yield* BootService.BootService;
  const step = input.step ?? (() => Effect.void);
  const homes = yield* resolveHomes(input);
  const { styalHome, platform, environment } = homes;
  if (
    (environment.T3CODE_THREAD_ID ?? "") !== "" ||
    (environment[BOOT_SERVICE_UNIT_ENV] ?? "") !== ""
  )
    return yield* refusal(
      "Run `styal move-to-t3` from a terminal of your own, not from a styal thread: it stops styal, which would stop this command too. Nothing changed.",
    );
  const resume = (journal: Journal) =>
    journal.service === null
      ? Effect.void
      : service.resume(journal.service).pipe(Effect.mapError(serviceRefusal("turn back on")));
  const keptAt = (journal: Journal) => homePaths(styalHome, journal).staged;
  const runner = yield* ProcessRunner.ProcessRunner;
  // Either app's service could start T3 Code or put back an older database at any moment.
  const checkT3 = (t3Home: string) =>
    Effect.all([refuseUpdateTrial(t3Home, "T3 Code"), refuseT3Service(t3Home)], {
      discard: true,
    }).pipe(
      Effect.provideService(ProcessRunner.ProcessRunner, runner),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );
  const refuseUpdateTrials = (t3Home: string) =>
    Effect.all([refuseUpdateTrial(styalHome, "styal"), checkT3(t3Home)], { discard: true });
  const switchBack = (journal: Journal) =>
    switchOut({
      styalHome,
      journal,
      platform,
      checkT3: checkT3(journal.t3Home),
      resumeService: resume(journal),
      step,
      ...(input.openFiles === undefined ? {} : { openFiles: input.openFiles }),
    });
  const afterRollBack = (result: {
    readonly serviceResumed: boolean;
    readonly movedByAnother: boolean;
  }) =>
    result.movedByAnother
      ? ", except that another move, from another styal home linked to the same data, has moved it meanwhile; its background service stays off"
      : result.serviceResumed
        ? " and its background service is on again"
        : "";
  /** A kill leaves the journal for the next run; any other failure rolls back now. */
  const orRollBack = <A, E2, R2>(run: Effect.Effect<A, E2, R2>) =>
    run.pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Console.error(
              "Interrupted. Run `styal move-to-t3` again to finish or roll back what was started.",
            ).pipe(Effect.andThen(Effect.failCause(cause)))
          : readJournal(styalHome).pipe(
              Effect.flatMap((current) =>
                current === undefined
                  ? Effect.void
                  : switchBack(current).pipe(
                      Effect.flatMap((result) =>
                        Console.error(
                          `Nothing was switched: styal is as it was${afterRollBack(result)}.`,
                        ),
                      ),
                    ),
              ),
              Effect.catchCause((rollback) =>
                Console.error(
                  `The move could not roll itself back (${Cause.pretty(rollback)}). Run \`styal move-to-t3 --undo\` to finish rolling back.`,
                ),
              ),
              Effect.andThen(Effect.failCause(cause)),
            ),
      ),
    );

  const found = yield* readJournal(styalHome);
  const t3Home = found?.t3Home ?? homes.t3Home;
  if (Option.isSome(input.t3Home) && homes.t3Home !== t3Home)
    return yield* refusal(
      `This styal home's move went to ${t3Home}, not ${input.t3Home.value}. Rerun without --t3-home.`,
    );
  // The renames would carry styal's own home, journal included, with them.
  const real = (target: string) => {
    let existingPart = target;
    while (!NodeFS.existsSync(existingPart) && path.dirname(existingPart) !== existingPart)
      existingPart = path.dirname(existingPart);
    return path.join(NodeFS.realpathSync.native(existingPart), path.relative(existingPart, target));
  };
  // styal's userdata can be a link to somewhere else.
  const sources = [real(styalHome), real(homes.stateDir)];
  const realT3 = real(t3Home);
  if (sources.some((source) => isInside(source, realT3) || isInside(realT3, source)))
    return yield* refusal(
      `The styal home ${styalHome} and the T3 Code home ${t3Home} are inside one another. Choose another with --t3-home. Nothing changed.`,
    );

  // Held until this run ends: one mover per T3 Code home, and none while another recovers.
  yield* holdMoverLock(t3Home);
  // And one per styal data, whichever styal home linked to it the move runs from.
  yield* holdSourceMoverLock(homes.stateDir);
  const existing = yield* readJournal(styalHome);
  // Started meanwhile by a mover for another T3 Code home, which holds its own lock.
  if (existing !== undefined && existing.t3Home !== t3Home)
    return yield* refusal(
      `Another \`styal move-to-t3\` is moving this styal home to ${existing.t3Home}. Nothing changed.`,
    );
  if (existing !== undefined) {
    // A journal copied along with its styal home would otherwise rename the original's folders.
    if (
      existing.source !== homeIdentity(homes.stateDir) ||
      existing.t3HomeId !== homeIdentity(t3Home)
    )
      return yield* refusal(
        `The move's journal in ${styalHome} was written for other folders than ${homes.stateDir} and ${t3Home} are now: it was copied along with this styal home, or one of the homes was replaced since. The move changes nothing rather than guess; run it on the styal home the move started from.`,
      );
    if (existing.phase === "moved" && !input.undo)
      return yield* refusal(
        `This styal home was already moved to T3 Code in ${existing.t3Home}. To go back to styal, run \`styal move-to-t3 --undo\`.`,
      );
    if (existing.phase === "switching" && !input.undo && switchResumes(styalHome, existing)) {
      yield* orRollBack(
        Effect.scoped(
          Effect.gen(function* () {
            yield* lockStyalHome(homes);
            yield* refuseUpdateTrial(styalHome, "styal");
            yield* switchIn({
              styalHome,
              journal: existing,
              platform,
              setAsideT3Data: input.setAsideT3Data,
              checkT3: checkT3(t3Home),
              step,
              ...(input.openFiles === undefined ? {} : { openFiles: input.openFiles }),
            });
          }),
        ),
      );
      return yield* Console.log(
        `An interrupted move was finished. styal's data is now T3 Code's in ${existing.t3Home}; styal's own copy is unchanged. To go back, run \`styal move-to-t3 --undo\`.`,
      );
    }
    const result = yield* switchBack(existing);
    return yield* Console.log(
      existing.phase === "stopping" || (existing.phase === "switching" && !input.undo)
        ? `An interrupted move was rolled back. styal is as it was${afterRollBack(result)}. Run \`styal move-to-t3\` again to move.`
        : [
            `Undone. T3 Code's data in ${existing.t3Home} is as it was before the move, and styal is as it was${afterRollBack(result)}.`,
            `What was moved, including anything done in T3 Code since, is kept in ${keptAt(existing)}.`,
          ].join("\n"),
    );
  }
  if (input.undo) return yield* refusal("Nothing to undo: this styal home has not been moved.");
  const markerPath = path.join(homes.stateDir, MOVED_MARKER_FILE);
  if (yield* fs.exists(markerPath))
    return yield* refusal(
      `${markerPath} says this data was moved to T3 Code, but this styal home has no journal of that move: another styal home linked to the same data moved it, or the journal was lost. The move changes nothing rather than guess.`,
    );
  // Preflight while styal still runs, without writing to T3 Code's home: the switch checks again.
  const t3Userdata = path.join(t3Home, "userdata");
  if (yield* fs.exists(path.join(t3Userdata, "server-owner.sqlite")))
    yield* Effect.scoped(lockFolder(t3Userdata, platform));
  yield* refuseUpdateTrials(t3Home);
  yield* checkExistingT3Data(t3Home, input.setAsideT3Data);
  const stage = yield* input.prepare(homes);
  const serviceFound = yield* service.snapshot.pipe(Effect.mapError(serviceRefusal("check")));
  let journal: Journal = {
    phase: "stopping",
    t3Home,
    stageDir: yield* newStageDir(homes),
    source: homeIdentity(homes.stateDir),
    t3HomeId: homeIdentity(t3Home),
    service: serviceFound ?? null,
  };
  yield* createJournal(styalHome, journal);
  yield* step("journal-written");

  const switched = yield* orRollBack(
    Effect.scoped(
      Effect.gen(function* () {
        if (journal.service !== null)
          yield* service.suspend(journal.service).pipe(Effect.mapError(serviceRefusal("stop")));
        yield* step("service-suspended");
        yield* lockStyalHome(homes);
        // Under the CLI lock: another styal home linked to the same data may have moved it.
        if (markedBy(homePaths(styalHome, journal).marker) !== undefined)
          return yield* refusal(
            "Another `styal move-to-t3`, run from another styal home linked to the same data, moved this data meanwhile. Nothing more was changed. Undo that move from the styal home it was run from first.",
          );
        yield* refuseUpdateTrials(t3Home);
        yield* stage(journal.stageDir);
        yield* step("staged");
        yield* verifyStage(journal.stageDir);
        return yield* switchIn({
          styalHome,
          journal,
          platform,
          setAsideT3Data: input.setAsideT3Data,
          checkT3: checkT3(t3Home),
          step,
          ...(input.openFiles === undefined ? {} : { openFiles: input.openFiles }),
        });
      }),
    ),
  );
  journal = switched.journal;
  const paths = homePaths(styalHome, journal);
  yield* Console.log(
    [
      `Moved. T3 Code's data in ${paths.dest} is now your styal projects and threads.`,
      ...(journal.folders?.original
        ? [`T3 Code's earlier data (${switched.holds}) is kept in ${paths.setAside}.`]
        : []),
      `styal's own copy in ${styalHome} is unchanged and styal will not open it while moved; its background service stays off.`,
      "Open T3 Code to continue. To go back to styal, run `styal move-to-t3 --undo`.",
    ].join("\n"),
  );
  return journal;
}, Effect.scoped);

export const moveToT3Command = Command.make("move-to-t3", {
  baseDir: baseDirFlag,
  stageOnly: Flag.Boolean("stage-only").pipe(
    Flag.withDescription(
      "Build and verify the T3 Code home in a staging folder and change nothing else.",
    ),
    Flag.withDefault(false),
  ),
  undo: Flag.Boolean("undo").pipe(
    Flag.withDescription("Put T3 Code's data and styal back as they were before the move."),
    Flag.withDefault(false),
  ),
  t3Home: Flag.String("t3-home").pipe(
    Flag.withDescription("T3 Code home to move into (default ~/.t3)."),
    Flag.optional,
  ),
  setAsideT3Data: Flag.Boolean("set-aside-t3-data").pipe(
    Flag.withDescription(
      "Set aside T3 Code's existing threads (kept, not merged) and use styal's instead.",
    ),
    Flag.withDefault(false),
  ),
  allowSettleScripts: Flag.Boolean("allow-settle-scripts").pipe(
    Flag.withDescription("Accept the listed scripts T3 Code runs when it settles threads."),
    Flag.withDefault(false),
  ),
  rehearsal: Flag.Boolean("rehearsal-interrupt-supplied-run").pipe(
    Flag.withHidden,
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription("Move this styal home's projects and threads to T3 Code."),
  // Unlisted until the release that offers the move.
  Command.unlisted,
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const obtainEngine: ObtainEngine = (cacheDir, asset) =>
        obtainStockEngine({
          cacheDir,
          asset,
          sources: STOCK_ENGINE_SOURCES,
          // @effect-diagnostics-next-line globalConsole:off
          log: (line) => console.log(line),
        });
      if (flags.stageOnly) {
        if (flags.undo) return yield* refusal("--stage-only and --undo cannot be combined.");
        const result = yield* runMoveToT3Stage({ ...flags, obtainEngine });
        return yield* Console.log(
          [
            `Staged in ${result.stageDir}. The move wrote only inside ${result.moveRoot} and a private temporary folder it removed; styal is untouched and can be started again.`,
            `T3 Code v0.1.14 upgraded the staged copy to its migration ${result.ledger}, settled ${result.threadsSettledAtFirstBoot} finished threads and ${result.stop === "exited" ? "exited, completing its own shutdown, when asked to stop" : "was ended by the move"}. It could find no git, gh or agent program and had every provider turned off; it read, but could not change, your project folders. The result passed T3 Code's own data checks, its recovery checks and a row-by-row comparison with styal's data.`,
          ].join("\n"),
        );
      }
      const homes = yield* resolveHomes(flags);
      yield* runMoveToT3({
        ...flags,
        prepare: (homes) => prepareStage(homes, { ...flags, obtainEngine }),
      }).pipe(
        Effect.provide(
          BootService.layer({
            baseDir: homes.styalHome,
            logsDir: (yield* Path.Path).join(homes.stateDir, "logs"),
            cliVersion: packageJson.version,
          }).pipe(Layer.provideMerge(ProcessRunner.layer)),
        ),
      );
    }).pipe(
      Effect.provide([
        ManagedPolicy.layer,
        ManagedPolicy.windowsRegistryLayer,
        FetchHttpClient.layer,
      ]),
      Effect.catchTags({
        ManagedPolicyFileError: (error) => Effect.fail(refusal(error.message)),
      }),
      // A refusal is an answer, not a crash: print it without a stack trace.
      Effect.catchTags({
        MoveToT3Refusal: (error) =>
          Console.error(error.detail).pipe(
            Effect.andThen(
              Effect.sync(() => {
                process.exitCode = 1;
              }),
            ),
          ),
      }),
    ),
  ),
);
