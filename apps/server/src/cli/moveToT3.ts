import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";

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
  const platform = yield* HostProcess.Platform;
  return yield* Effect.tryPromise({
    try: () =>
      stageMoveToT3({
        styalHome,
        otherStyalHomes: [path.join(homeDir, ".styal"), environment.STYAL_HOME ?? ""].filter(
          (home) => home.trim().length > 0,
        ),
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
}, Effect.scoped);

export const moveToT3Command = Command.make("move-to-t3", {
  baseDir: baseDirFlag,
  stageOnly: Flag.Boolean("stage-only").pipe(
    Flag.withDescription("Build the T3 Code home in a staging folder and change nothing else."),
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
      const { stageDir } = yield* runMoveToT3Stage(flags).pipe(
        Effect.provide(ManagedPolicy.layer),
        Effect.catchTags({
          ManagedPolicyFileError: (error) => Effect.fail(refusal(error.message)),
        }),
      );
      yield* Console.log(
        `Staged in ${stageDir}. Nothing outside it changed; styal is untouched and can be started again.\nThe staged settings are not yet checked against T3 Code's own schema, so do not start T3 Code on this folder.`,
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
