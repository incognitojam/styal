import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";

import * as ProcessRunner from "../processRunner.ts";
import { serviceLauncherIsRunning, serviceLauncherLockPath } from "../serviceLauncher.ts";
import { MoveToT3Refusal } from "./refusal.ts";

/** Stock T3 Code v0.1.14's per-user service, as its `cloud/bootService.ts` installs it. */
const T3_LAUNCHD_LABEL = "com.t3tools.t3code.service";
/** `schtasks /Query /HRESULT` exits with this when the task is not registered. */
const WINDOWS_TASK_NOT_FOUND = 0x80070002;

const installed = () =>
  new MoveToT3Refusal({
    detail:
      "T3 Code's background service is installed on this computer. Remove it for the move with `t3 service uninstall`, which keeps T3 Code's data, then retry. Nothing changed.",
    report: ["T3 Code's background service is installed"],
  });

/**
 * Stock's launcher holds its lock only on Windows, and its failed update trial puts an older
 * database back over its home, so the move refuses while that service is installed at all.
 */
export const refuseT3Service = Effect.fn("moveToT3.refuseT3Service")(function* (
  t3Home: string,
  /** Present while systemd runs this machine; tests point it elsewhere. */
  systemdRunning = "/run/systemd/system",
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runner = yield* ProcessRunner.ProcessRunner;
  const platform = yield* HostProcess.Platform;
  const homeDir = yield* HostProcess.HomeDirectory;
  const environment = yield* HostProcess.Environment;

  const xdgConfigHome = environment.XDG_CONFIG_HOME ?? "";
  const localAppData = environment.LOCALAPPDATA ?? "";
  const unitPath =
    platform === "linux"
      ? path.join(
          path.isAbsolute(xdgConfigHome) ? xdgConfigHome : path.join(homeDir, ".config"),
          "systemd",
          "user",
          "t3code.service",
        )
      : platform === "darwin"
        ? path.join(homeDir, "Library", "LaunchAgents", `${T3_LAUNCHD_LABEL}.plist`)
        : platform === "win32" && localAppData !== ""
          ? path.join(localAppData, "t3code", "t3code-task.xml")
          : undefined;
  // A file that cannot be checked may still be the unit.
  if (unitPath !== undefined && (yield* fs.exists(unitPath).pipe(Effect.orElseSucceed(() => true))))
    return yield* installed();

  const cannotCheck = (error: { readonly message: string }) =>
    new MoveToT3Refusal({
      detail: `Could not check for T3 Code's background service (${error.message}). Nothing changed.`,
      report: ["T3 Code's background service could not be checked"],
    });
  // No systemd or launchctl means no service.
  const run = (command: string, args: ReadonlyArray<string>) =>
    runner.run({ command, args, timeout: Duration.seconds(5) }).pipe(
      Effect.asSome,
      Effect.catchIf(
        (error) =>
          error._tag === "ProcessSpawnError" &&
          error.cause instanceof PlatformError.PlatformError &&
          error.cause.reason._tag === "NotFound",
        () => Effect.succeedNone,
      ),
      Effect.mapError(cannotCheck),
    );
  const ran = (result: Option.Option<ProcessRunner.ProcessRunOutput>) =>
    Option.isSome(result) && result.value.code === 0;

  if (platform === "linux") {
    // Stock installs the unit wherever the user manager says, which may not be the default
    // directory; an unknown unit shows `LoadState=not-found` and exits 0.
    const shown = yield* run("systemctl", [
      "--user",
      "show",
      "t3code.service",
      "--property=LoadState,ActiveState",
    ]);
    // Without systemctl on PATH a machine systemd runs could still start the service.
    if (
      Option.isNone(shown) &&
      (yield* fs.exists(systemdRunning).pipe(Effect.orElseSucceed(() => true)))
    )
      return yield* cannotCheck({ message: "systemd runs here, but systemctl is not on PATH" });
    if (Option.isSome(shown)) {
      // Refused rather than assumed absent: a service the manager would start could run mid-move.
      if (shown.value.code !== 0) {
        return yield* new MoveToT3Refusal({
          detail: `Could not ask systemd's user manager whether T3 Code's background service is installed (systemctl exited with code ${shown.value.code}). This usually means this terminal is not part of a login session, such as an SSH session without lingering. Run the move from a desktop or SSH login session, or enable lingering with \`loginctl enable-linger\`, then retry. Nothing changed.`,
          report: ["systemd's user manager could not be asked"],
        });
      }
      const property = (name: string) =>
        shown.value.stdout.match(new RegExp(`^${name}=(.*)$`, "m"))?.[1]?.trim();
      const loadState = property("LoadState");
      if (loadState === undefined) {
        return yield* cannotCheck({ message: "systemctl did not report the unit's load state" });
      }
      if (
        loadState !== "not-found" ||
        ["active", "activating", "deactivating", "reloading"].includes(
          property("ActiveState") ?? "",
        )
      )
        return yield* installed();
    }
  } else if (platform === "darwin") {
    const uid = yield* HostProcess.UserId;
    if (ran(yield* run("launchctl", ["print", `gui/${uid}/${T3_LAUNCHD_LABEL}`])))
      return yield* installed();
  } else if (platform === "win32") {
    const task = `t3code-${environment.USERDOMAIN ?? ""}-${environment.USERNAME ?? ""}`;
    const query = yield* run("schtasks", ["/Query", "/TN", task, "/HRESULT"]);
    if (
      Option.isSome(query) &&
      query.value.code !== 0 &&
      Number(query.value.code) >>> 0 !== WINDOWS_TASK_NOT_FOUND
    ) {
      return yield* cannotCheck({ message: `schtasks exited with code ${query.value.code}` });
    }
    if (
      ran(query) ||
      (yield* Effect.tryPromise({
        try: () => serviceLauncherIsRunning(serviceLauncherLockPath(t3Home)),
        catch: (cause) => cannotCheck({ message: String(cause) }),
      }))
    )
      return yield* installed();
  }
});
