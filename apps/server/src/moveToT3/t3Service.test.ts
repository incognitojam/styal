import * as NodeSqlite from "node:sqlite";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as NodeServices from "../nodeServices.ts";
import * as ProcessRunner from "../processRunner.ts";
import { serviceLauncherLockPath } from "../serviceLauncher.ts";
import { refuseT3Service } from "./t3Service.ts";

const check = Effect.fn("test.check_t3_service")(function* (input: {
  readonly platform: NodeJS.Platform;
  /** Exit code and output by command line; absent commands are not installed. */
  readonly commands?: Record<string, { readonly code: number; readonly stdout?: string }>;
  readonly unit?: boolean;
  readonly launcher?: boolean;
  /** Whether systemd runs the machine. */
  readonly systemd?: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "styal-t3-service-test-" });
  const t3Home = path.join(home, ".t3");
  const localAppData = path.join(home, "AppData", "Local");
  const unitPath = {
    linux: path.join(home, ".config", "systemd", "user", "t3code.service"),
    darwin: path.join(home, "Library", "LaunchAgents", "com.t3tools.t3code.service.plist"),
    win32: path.join(localAppData, "t3code", "t3code-task.xml"),
  }[input.platform as "linux" | "darwin" | "win32"];
  if (input.unit === true) {
    yield* fs.makeDirectory(path.dirname(unitPath), { recursive: true });
    yield* fs.writeFileString(unitPath, "unit\n");
  }
  if (input.launcher === true) {
    yield* fs.makeDirectory(path.join(t3Home, "runtime"), { recursive: true });
    const lock = new NodeSqlite.DatabaseSync(serviceLauncherLockPath(t3Home));
    lock.exec("BEGIN EXCLUSIVE");
    yield* Effect.addFinalizer(() => Effect.sync(() => lock.close()));
  }
  const runner = ProcessRunner.ProcessRunner.of({
    run: (request) => {
      const result = input.commands?.[`${request.command} ${request.args.join(" ")}`];
      return result === undefined
        ? Effect.fail(
            new ProcessRunner.ProcessSpawnError({
              command: request.command,
              argumentCount: request.args.length,
              cause: PlatformError.systemError({
                _tag: "NotFound",
                module: "ChildProcess",
                method: "spawn",
              }),
            }),
          )
        : Effect.succeed({
            stdout: result.stdout ?? "",
            stderr: "",
            code: ChildProcessSpawner.ExitCode(result.code),
            timedOut: false,
            stdoutTruncated: false,
            stderrTruncated: false,
            stdoutInvalidUtf8: false,
            stderrInvalidUtf8: false,
          });
    },
  });
  return yield* refuseT3Service(
    t3Home,
    input.systemd === true ? home : path.join(home, "no-systemd"),
  ).pipe(
    Effect.provideService(ProcessRunner.ProcessRunner, runner),
    Effect.provideService(HostProcess.Platform, input.platform),
    Effect.provideService(HostProcess.HomeDirectory, home),
    Effect.provideService(HostProcess.UserId, 501),
    Effect.provideService(HostProcess.Environment, {
      LOCALAPPDATA: localAppData,
      USERDOMAIN: "PC",
      USERNAME: "theo",
    }),
    Effect.flip,
    Effect.map((refusal) => refusal.detail),
    Effect.orElseSucceed(() => undefined),
  );
});

const refused = expect.stringMatching(
  /^T3 Code.s background service is installed on this computer\./,
);

const cannotCheck = expect.stringMatching(/^Could not check for T3 Code.s background service /);
const noUserManager = expect.stringMatching(
  /^Could not ask systemd.s user manager .* enable lingering with `loginctl enable-linger`/,
);
const show = "systemctl --user show t3code.service --property=LoadState,ActiveState";
const query = "schtasks /Query /TN t3code-PC-theo /HRESULT";
const taskNotFound = 0x80070002;

it.effect.each([
  ["no service and no service manager", { platform: "linux" }, undefined],
  ["systemd without systemctl on PATH", { platform: "linux", systemd: true }, cannotCheck],
  ["an installed systemd unit", { platform: "linux", unit: true }, refused],
  [
    "an unknown systemd unit",
    {
      platform: "linux",
      commands: { [show]: { code: 0, stdout: "LoadState=not-found\nActiveState=inactive\n" } },
    },
    undefined,
  ],
  [
    "a stopped systemd unit outside the default directory",
    {
      platform: "linux",
      commands: { [show]: { code: 0, stdout: "ActiveState=inactive\nLoadState=loaded\n" } },
    },
    refused,
  ],
  [
    "a removed systemd unit waiting to restart",
    {
      platform: "linux",
      commands: { [show]: { code: 0, stdout: "LoadState=not-found\nActiveState=activating\n" } },
    },
    refused,
  ],
  [
    "a user manager that cannot be asked",
    { platform: "linux", commands: { [show]: { code: 1 } } },
    noUserManager,
  ],
  ["an installed launch agent", { platform: "darwin", unit: true }, refused],
  [
    "a loaded launch agent",
    {
      platform: "darwin",
      commands: { "launchctl print gui/501/com.t3tools.t3code.service": { code: 0 } },
    },
    refused,
  ],
  [
    "an unloaded launch agent",
    {
      platform: "darwin",
      commands: { "launchctl print gui/501/com.t3tools.t3code.service": { code: 113 } },
    },
    undefined,
  ],
  ["a Windows task copy", { platform: "win32", unit: true }, refused],
  ["a registered Windows task", { platform: "win32", commands: { [query]: { code: 0 } } }, refused],
  [
    "a running Windows launcher",
    { platform: "win32", commands: { [query]: { code: taskNotFound } }, launcher: true },
    refused,
  ],
  [
    "no Windows task",
    { platform: "win32", commands: { [query]: { code: taskNotFound } } },
    undefined,
  ],
  [
    "a Windows task that cannot be queried",
    { platform: "win32", commands: { [query]: { code: 1 } } },
    cannotCheck,
  ],
] as const)("refuses the move with stock T3 Code's service: %s", ([, input, expected]) =>
  Effect.gen(function* () {
    expect(yield* check(input)).toEqual(expected);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
