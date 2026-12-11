// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics globalTimers:off
// Plain Node, so a test's stand-in parent process can load it directly.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import type * as NodeStream from "node:stream";

/** How long the guard may take to answer each step of its setup. */
const SETUP_WITHIN_MS = 15_000;

/**
 * The guard reads, line by line from a pipe this process holds: the engine's process id, then
 * `disarm`. When the pipe closes first, because this process ended in any way, it stops the
 * engine's tree from that id. It says `ready` and `armed <pid>` so the mover knows it works.
 */
const posixScript = [
  "echo ready",
  "read pid || exit 0",
  'echo "armed $pid"',
  "read cmd",
  '[ "$cmd" = disarm ] && exit 0',
  // The engine leads its own process group; give its shutdown a moment before forcing it.
  // `kill -s` is the form every POSIX shell accepts, dash included.
  'kill -s TERM -- "-$pid" 2>/dev/null; sleep 5; kill -s KILL -- "-$pid" 2>/dev/null',
].join("\n");
// `set /p` returns when its input closes; `!var!` reads a value set on the same line.
const windowsScript =
  '"echo ready& set /p pid=& (if not defined pid exit /b 0)& echo armed !pid!& set /p cmd=& if not "!cmd!"=="disarm" taskkill /pid !pid! /t /f"';

export interface ParentGuard {
  /** Hands the guard the engine's id; resolves once the guard has confirmed it. */
  readonly arm: (enginePid: number) => Promise<void>;
  /** Releases the guard. Only once the engine's exit is confirmed. */
  readonly disarm: () => void;
  /** Settles if the guard ends before it is disarmed, which leaves the engine unguarded. */
  readonly lost: Promise<void>;
  /** Settles when the guard process has ended, for whatever reason. */
  readonly closed: Promise<void>;
}

/**
 * Starts the guard before the engine exists and resolves once it is running. Stock stops only
 * when asked, so without it an engine whose mover died would keep running.
 */
export function startParentGuard(input: {
  readonly platform: NodeJS.Platform;
  readonly systemRoot: string | undefined;
  /** The POSIX shell; tests point it elsewhere to see a guard that cannot start. */
  readonly shell?: string;
}): Promise<ParentGuard> {
  const systemRoot = input.systemRoot ?? "C:\\Windows";
  const guard =
    input.platform === "win32"
      ? NodeChildProcess.spawn(
          NodePath.win32.join(systemRoot, "System32", "cmd.exe"),
          ["/d", "/v:on", "/s", "/c", windowsScript],
          {
            env: { SystemRoot: systemRoot, PATH: NodePath.win32.join(systemRoot, "System32") },
            stdio: ["pipe", "pipe", "ignore"],
            detached: true,
            windowsHide: true,
            windowsVerbatimArguments: true,
          },
        )
      : NodeChildProcess.spawn(input.shell ?? "/bin/sh", ["-c", posixScript], {
          stdio: ["pipe", "pipe", "ignore"],
          detached: true,
        });
  const lifeline = guard.stdin as NodeStream.Writable & { unref?: () => void };
  const replies = guard.stdout as NodeStream.Readable & { unref?: () => void };
  let disarmed = false;
  let output = "";
  const waiters: Array<{ line: string; resolve: () => void }> = [];
  replies.setEncoding("utf8");
  replies.on("data", (chunk: string) => {
    output += chunk;
    const lines = new Set(output.split(/\r?\n/u).map((line) => line.trim()));
    for (let index = waiters.length - 1; index >= 0; index--)
      if (lines.has(waiters[index]!.line)) waiters.splice(index, 1)[0]!.resolve();
  });
  const ended = new Promise<string>((resolve) => {
    guard.once("error", (error) => resolve(`could not start: ${error.message}`));
    guard.once("exit", (code) => resolve(`exited with code ${code}`));
  });
  lifeline.on("error", () => {});
  const awaitLine = (line: string) =>
    Promise.race([
      new Promise<void>((resolve) => waiters.push({ line, resolve })),
      ended.then((why) => Promise.reject(new Error(`The move's guard process ${why}.`))),
      new Promise<void>((_, reject) => {
        const timer = setTimeout(
          () => reject(new Error("The move's guard process did not answer.")),
          SETUP_WITHIN_MS,
        );
        timer.unref();
      }),
    ]);
  const lost = ended.then(() => {
    if (disarmed) return new Promise<void>(() => {});
  });
  return awaitLine("ready").then(
    () => ({
      arm: async (enginePid: number) => {
        lifeline.write(`${enginePid}${input.platform === "win32" ? "\r\n" : "\n"}`);
        await awaitLine(`armed ${enginePid}`);
        // Neither the guard nor its pipes may keep this process alive.
        guard.unref();
        lifeline.unref?.();
        replies.unref?.();
      },
      disarm: () => {
        disarmed = true;
        lifeline.end(input.platform === "win32" ? "disarm\r\n" : "disarm\n");
      },
      lost,
      closed: ended.then(() => {}),
    }),
    (error: unknown) => {
      guard.kill("SIGKILL");
      throw error;
    },
  );
}
