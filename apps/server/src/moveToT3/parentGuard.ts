// @effect-diagnostics nodeBuiltinImport:off
// Plain Node, so a test's stand-in parent process can load it directly.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import type * as NodeStream from "node:stream";

/**
 * Stock stops only when asked, so an engine whose parent died would keep running. This guard is
 * a separate, detached process holding the read end of a pipe from this one: when this process
 * ends in any way the pipe closes, and the guard stops the engine's process tree, found only from
 * the id captured at spawn. `disarm` ends the guard once the engine has stopped.
 */
export function armParentGuard(input: {
  readonly enginePid: number;
  readonly platform: NodeJS.Platform;
  readonly systemRoot: string | undefined;
}) {
  const { enginePid, platform } = input;
  const systemRoot = input.systemRoot ?? "C:\\Windows";
  const guard =
    platform === "win32"
      ? NodeChildProcess.spawn(
          NodePath.win32.join(systemRoot, "System32", "cmd.exe"),
          // `set /p` returns when its input closes.
          ["/d", "/s", "/c", `"set /p _= & taskkill /pid ${enginePid} /t /f"`],
          {
            env: { SystemRoot: systemRoot, PATH: NodePath.win32.join(systemRoot, "System32") },
            stdio: ["pipe", "ignore", "ignore"],
            detached: true,
            windowsHide: true,
            windowsVerbatimArguments: true,
          },
        )
      : NodeChildProcess.spawn(
          "/bin/sh",
          [
            "-c",
            // The engine leads its own process group; give its shutdown a moment before forcing it.
            // `kill -s` is the form every POSIX shell accepts, dash included.
            'read _; kill -s TERM -- "-$1" 2>/dev/null; sleep 5; kill -s KILL -- "-$1" 2>/dev/null',
            "guard",
            String(enginePid),
          ],
          { stdio: ["pipe", "ignore", "ignore"], detached: true },
        );
  const lifeline = guard.stdin as NodeStream.Writable & { unref?: () => void };
  // Neither the guard nor its pipe may keep this process alive.
  guard.unref();
  lifeline.unref?.();
  guard.on("error", () => {});
  lifeline.on("error", () => {});
  return {
    disarm: () => {
      guard.kill("SIGKILL");
      lifeline.destroy();
    },
  };
}
