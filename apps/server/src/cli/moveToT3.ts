import { cliArchivePlatformKey } from "@t3tools/shared/cliRelease";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";
import { FetchHttpClient } from "effect/http";

import { isInside } from "../moveToT3/convert.ts";
import {
  STOCK_ENGINE_ASSETS,
  STOCK_ENGINE_SOURCES,
  type StockEngineAsset,
  obtainStockEngine,
} from "../moveToT3/engine.ts";
import { findStockManagedPolicy, firstBootStock } from "../moveToT3/firstBoot.ts";
import { MoveToT3Failed, MoveToT3Refusal } from "../moveToT3/refusal.ts";
import { stageMoveToT3 } from "../moveToT3/stage.ts";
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

export const runMoveToT3Stage = Effect.fn("cli.moveToT3.stage")(function* (input: {
  readonly baseDir: Option.Option<string>;
  readonly t3Home: Option.Option<string>;
  readonly allowSettleScripts: boolean;
  readonly rehearsal: boolean;
  /** Returns the verified engine archive, cached in `cacheDir`. */
  readonly obtainEngine: (
    cacheDir: string,
    asset: StockEngineAsset,
  ) => ReturnType<typeof obtainStockEngine>;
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
  const platform = yield* HostProcess.Platform;
  const platformKey = cliArchivePlatformKey(platform, yield* HostProcess.Architecture);
  if (platformKey === undefined)
    return yield* refusal(
      `T3 Code publishes no engine for ${platform} on ${yield* HostProcess.Architecture}, so the move cannot check your data. Nothing changed.`,
    );
  const otherStyalHomes = [path.join(homeDir, ".styal"), environment.STYAL_HOME ?? ""].filter(
    (home) => home.trim().length > 0,
  );
  const moveRoot = path.join(t3Home, ".styal-move");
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
  // Preflight: the engine is fetched and checked while styal may still be running.
  const asset = STOCK_ENGINE_ASSETS[platformKey];
  const archive = yield* input.obtainEngine(path.join(moveRoot, "engine"), asset);
  const stopped = (detail: string) =>
    Effect.fail(
      refusal(
        `${detail} Quit the styal app and stop its background service, then retry. Nothing changed.`,
      ),
    );
  yield* ServerOwnership.holdStoppedHomeLock(path.join(stateDir, "server-runtime.json")).pipe(
    Effect.provide(ProcessRunner.layer),
    Effect.catchTags({
      ServerAlreadyRunningError: () => stopped(`styal is running on ${styalHome}.`),
      OlderBootServiceError: (error) => Effect.fail(refusal(error.message)),
      OwnershipLockMissingError: (error) => Effect.fail(refusal(error.message)),
      ServerOwnershipError: (error) =>
        stopped(`Could not prove styal is stopped on ${styalHome} (${String(error.cause)}).`),
    }),
  );
  // styal applies its managed policy when it reads settings, so none of it is in settings.json.
  const policy = yield* ManagedPolicy.ManagedPolicy;
  if (policy.document !== undefined)
    return yield* new MoveToT3Refusal({
      detail: `An administrator manages styal on this machine with the policy from ${policy.path}. T3 Code ignores it and reads its own policy from ${t3PolicyLocation(yield* HostProcess.Platform)}. Ask the administrator to set an equivalent T3 Code policy there; the move refuses while styal's own policy applies, so they then remove it while styal is stopped. Nothing changed.`,
      report: ["A styal managed policy applies; T3 Code reads only its own."],
    });
  const attempt = DateTime.formatIso(yield* DateTime.now).replace(/[:.]/g, "-");
  const staged = yield* Effect.tryPromise({
    try: () =>
      stageMoveToT3({
        styalHome,
        otherStyalHomes,
        t3Home,
        allowSettleScripts: input.allowSettleScripts,
        rehearsal: input.rehearsal,
        attempt,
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
    environment,
    protectedValues: staged.protectedValues,
    // @effect-diagnostics-next-line globalConsole:off
    log: (line) => console.log(line),
  });
  return { ...staged, ...booted, moveRoot };
}, Effect.scoped);

export const moveToT3Command = Command.make("move-to-t3", {
  baseDir: baseDirFlag,
  stageOnly: Flag.Boolean("stage-only").pipe(
    Flag.withDescription(
      "Build and verify the T3 Code home in a staging folder and change nothing else.",
    ),
    Flag.withDefault(false),
  ),
  t3Home: Flag.String("t3-home").pipe(
    Flag.withDescription("T3 Code home to stage beside (default ~/.t3)."),
    Flag.optional,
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
  // Unlisted until the full move ships; only staging exists so far.
  Command.unlisted,
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      if (!flags.stageOnly)
        return yield* refusal("Only `styal move-to-t3 --stage-only` is available in this build.");
      const result = yield* runMoveToT3Stage({
        ...flags,
        obtainEngine: (cacheDir, asset) =>
          obtainStockEngine({
            cacheDir,
            asset,
            sources: STOCK_ENGINE_SOURCES,
            // @effect-diagnostics-next-line globalConsole:off
            log: (line) => console.log(line),
          }),
      }).pipe(
        Effect.provide([
          ManagedPolicy.layer,
          ManagedPolicy.windowsRegistryLayer,
          FetchHttpClient.layer,
        ]),
        Effect.catchTags({
          ManagedPolicyFileError: (error) => Effect.fail(refusal(error.message)),
        }),
      );
      yield* Console.log(
        [
          `Staged in ${result.stageDir}. The move wrote only inside ${result.moveRoot} and a private temporary folder it removed; styal is untouched and can be started again.`,
          `T3 Code v0.1.14 upgraded the staged copy to its migration ${result.ledger}, settled ${result.threadsSettledAtFirstBoot} finished threads and ${result.stop === "exited" ? "exited, completing its own shutdown, when asked to stop" : "was ended by the move"}. It could find no git, gh or agent program and had every provider turned off; it read, but could not change, your project folders. The result passed T3 Code's own data checks, its recovery checks and a row-by-row comparison with styal's data.`,
        ].join("\n"),
      );
    }).pipe(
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
