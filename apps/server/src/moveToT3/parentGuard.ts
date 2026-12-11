// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics globalTimers:off
// Plain Node, so a test's stand-in parent process can load it directly.
import * as NodeChildProcess from "node:child_process";
import * as NodeModule from "node:module";
import * as NodeSea from "node:sea";
import type * as NodeStream from "node:stream";

/** How long the guard may take to answer each step of its setup. */
const SETUP_WITHIN_MS = 15_000;

/**
 * The POSIX guard reads, line by line from a pipe: the engine's process id, then `disarm`. When
 * the pipe closes first, because the mover ended in any way, it stops the engine's process group.
 * It says `ready` and `armed <pid>` so the mover knows it works.
 */
export const POSIX_GUARD_SCRIPT = [
  // Its answers go to the mover, which may be gone; a failed answer must not end the guard.
  "trap '' PIPE",
  "echo ready",
  "read pid || exit 0",
  'echo "armed $pid"',
  "read cmd",
  '[ "$cmd" = disarm ] && exit 0',
  // The engine leads its own process group; give its shutdown a moment before forcing it.
  // `kill -s` is the form every POSIX shell accepts, dash included.
  'kill -s TERM -- "-$pid" 2>/dev/null; sleep 5; kill -s KILL -- "-$pid" 2>/dev/null',
].join("\n");
/**
 * On macOS and Linux the engine starts through this wrapper, which writes its own id, the
 * engine's once it `exec`s, to the guard before anything else, and does not start the engine if
 * it cannot. So the guard knows the engine even if the mover dies the moment it has started it.
 */
const posixLauncher = 'echo "$$" >&4 || exit 1; exec 4>&-; exec "$0" "$@"';

export interface ParentGuard {
  /** Starts the engine under the guard; throws, with nothing left running, if it cannot. */
  readonly spawnEngine: (
    command: string,
    args: ReadonlyArray<string>,
    options: NodeChildProcess.SpawnOptions & { readonly stdio: Array<unknown> },
  ) => NodeChildProcess.ChildProcess;
  /** Resolves once the guard has confirmed it watches `enginePid`. */
  readonly arm: (enginePid: number) => Promise<void>;
  /** Releases the guard once the engine's exit is confirmed; on Windows it ends what is left of it. */
  readonly disarm: () => void;
  /** Ends the guard when no engine was started. */
  readonly abandon: () => void;
  /** Whether the guard ended before it was disarmed, leaving the engine unguarded. */
  readonly ended: () => boolean;
  /** Settles if the guard ends before it is disarmed. */
  readonly lost: Promise<void>;
  /** Settles when the guard has ended, for whatever reason. */
  readonly closed: Promise<void>;
}

/**
 * Starts the guard before the engine exists and resolves once it is in place. Stock stops only
 * when asked, so without it an engine whose mover died would keep running.
 */
export function startParentGuard(input: {
  readonly platform: NodeJS.Platform;
  readonly systemRoot: string | undefined;
  /** The POSIX shell or the Windows kernel32; tests point it elsewhere to see a guard fail. */
  readonly unavailable?: boolean;
}): Promise<ParentGuard> {
  return input.platform === "win32"
    ? startWindowsGuard(input.unavailable ? "t3-missing-kernel32.dll" : "kernel32.dll")
    : startPosixGuard(input.unavailable ? "/missing/sh" : "/bin/sh");
}

function startPosixGuard(shell: string): Promise<ParentGuard> {
  const guard = NodeChildProcess.spawn(shell, ["-c", POSIX_GUARD_SCRIPT], {
    stdio: ["pipe", "pipe", "ignore"],
    detached: true,
  });
  const lifeline = guard.stdin as NodeStream.Writable & { unref?: () => void };
  const replies = guard.stdout as NodeStream.Readable & { unref?: () => void };
  let disarmed = false;
  let gone = false;
  // Every line the guard has said, so an answer that came before anyone waited still counts.
  const said = new Set<string>();
  let partial = "";
  const waiters: Array<{ line: string; resolve: () => void }> = [];
  replies.setEncoding("utf8");
  replies.on("data", (chunk: string) => {
    const lines = (partial + chunk).split(/\r?\n/u);
    partial = lines.pop()!;
    for (const line of lines) said.add(line.trim());
    for (let index = waiters.length - 1; index >= 0; index--)
      if (said.has(waiters[index]!.line)) waiters.splice(index, 1)[0]!.resolve();
  });
  const ended = new Promise<string>((resolve) => {
    guard.once("error", (error) => resolve(`could not start: ${error.message}`));
    guard.once("exit", (code) => resolve(`exited with code ${code}`));
  });
  void ended.then(() => {
    gone = true;
  });
  lifeline.on("error", () => {});
  const awaitLine = (line: string) =>
    said.has(line)
      ? Promise.resolve()
      : Promise.race([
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
      spawnEngine: (command, args, options) =>
        NodeChildProcess.spawn("/bin/sh", ["-c", posixLauncher, command, ...args], {
          ...options,
          // The launcher writes to descriptor 4 whatever comes before it.
          stdio: [
            ...options.stdio,
            ...Array.from({ length: Math.max(0, 4 - options.stdio.length) }, () => "ignore"),
            lifeline,
          ],
          // Its own process group, so the whole tree can be ended from its id.
          detached: true,
        } as NodeChildProcess.SpawnOptions),
      arm: async (enginePid: number) => {
        await awaitLine(`armed ${enginePid}`);
        // Neither the guard nor its pipes may keep this process alive.
        guard.unref();
        lifeline.unref?.();
        replies.unref?.();
      },
      disarm: () => {
        if (disarmed) return;
        disarmed = true;
        lifeline.end("disarm\n");
      },
      abandon: () => {
        disarmed = true;
        guard.kill("SIGKILL");
        lifeline.destroy();
        replies.destroy();
      },
      ended: () => gone && !disarmed,
      lost,
      closed: ended.then(() => {}),
    }),
    (error: unknown) => {
      guard.kill("SIGKILL");
      throw error;
    },
  );
}

// A single-executable server resolves packages on disk only through `require`.
const requireForFfi = NodeModule.createRequire(import.meta.url);
const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION = 9;
// JOBOBJECT_EXTENDED_LIMIT_INFORMATION on 64-bit Windows, and where its LimitFlags sit.
const EXTENDED_LIMIT_BYTES = 144;
const LIMIT_FLAGS_OFFSET = 16;
const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
const PROCESS_SET_QUOTA_AND_TERMINATE = 0x0100 | 0x0001;

/**
 * On Windows the engine starts through this launcher, run in a process of its own that starts
 * nothing until told to. It starts the engine, passes messages both ways, and exits with it.
 * Self-contained, so it also runs as a `node -e` script.
 */
export function engineLauncher(require: NodeJS.Require): void {
  const { spawn } = require("node:child_process") as typeof NodeChildProcess;
  let started = false;
  process.once("disconnect", () => {
    if (!started) process.exit(1);
  });
  process.once("message", (go: { command: string; args: Array<string> }) => {
    started = true;
    const engine = spawn(go.command, go.args, {
      stdio: ["inherit", "inherit", "inherit", "ipc"],
      detached: true,
      windowsHide: true,
    });
    engine.on("message", (message) => process.send?.(message));
    process.on("message", (message) => engine.send(message as NodeChildProcess.Serializable));
    engine.once("error", () => process.exit(1));
    engine.once("exit", (code) => process.exit(code ?? 1));
  });
}

/**
 * On Windows the guard is a kill-on-close job, allowing no breakaway, that only the launcher
 * joins, before it is told to start the engine. Windows then puts the engine, and all it starts,
 * in the job as each is created. The job ends with this process, or when the guard is released.
 */
function startWindowsGuard(library: string): Promise<ParentGuard> {
  try {
    const { DataType, load, open } = requireForFfi("ffi-rs") as typeof import("ffi-rs");
    open({ library: "t3-move-kernel32", path: library });
    const call = <T>(
      funcName: string,
      retType: (typeof DataType)[keyof typeof DataType],
      paramsType: Array<(typeof DataType)[keyof typeof DataType]>,
      paramsValue: Array<unknown>,
    ) =>
      load({
        library: "t3-move-kernel32",
        funcName,
        retType,
        paramsType,
        paramsValue,
      } as Parameters<typeof load>[0]) as T;
    const { BigInt: Handle, I32, U32, U8Array } = DataType;
    const closeHandle = (handle: bigint) => call<number>("CloseHandle", I32, [Handle], [handle]);
    const job = call<bigint>("CreateJobObjectW", Handle, [Handle, Handle], [0n, 0n]);
    if (!job) throw new Error("Windows did not create a job object");
    const limits = Buffer.alloc(EXTENDED_LIMIT_BYTES);
    limits.writeUInt32LE(JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, LIMIT_FLAGS_OFFSET);
    if (
      !call<number>(
        "SetInformationJobObject",
        I32,
        [Handle, I32, U8Array, U32],
        [job, JOB_OBJECT_EXTENDED_LIMIT_INFORMATION, limits, EXTENDED_LIMIT_BYTES],
      )
    ) {
      closeHandle(job);
      throw new Error("Windows did not set up the job object");
    }
    const assign = (pid: number) => {
      const target = call<bigint>(
        "OpenProcess",
        Handle,
        [U32, I32, U32],
        [PROCESS_SET_QUOTA_AND_TERMINATE, 0, pid],
      );
      if (!target) return false;
      try {
        return call<number>("AssignProcessToJobObject", I32, [Handle, Handle], [job, target]) !== 0;
      } finally {
        closeHandle(target);
      }
    };
    const launcher = NodeSea.isSea()
      ? ["__move-engine-launcher"]
      : ["-e", `(${engineLauncher.toString()})(require)`];
    let open_ = true;
    let resolveClosed: () => void = () => {};
    const closed = new Promise<void>((resolve) => {
      resolveClosed = resolve;
    });
    // Ends whatever is still in the job: nothing, once the engine has exited.
    const close = () => {
      if (!open_) return;
      open_ = false;
      closeHandle(job);
      resolveClosed();
    };
    return Promise.resolve({
      spawnEngine: (command, args, options) => {
        if (!open_) throw new Error("T3 Code would not be under the move's control.");
        const child = NodeChildProcess.spawn(process.execPath, launcher, {
          ...options,
          stdio: [0, 1, 2].map((fd) => options.stdio[fd] ?? "ignore").concat("ipc"),
          detached: true,
        } as NodeChildProcess.SpawnOptions);
        // It has started nothing yet, so stopping it leaves nothing running.
        if (child.pid === undefined || !assign(child.pid)) {
          child.kill();
          throw new Error("Windows would not put T3 Code under the move's control.");
        }
        child.send({ command, args });
        return child;
      },
      arm: async () => {},
      disarm: close,
      abandon: close,
      ended: () => false,
      lost: new Promise<void>(() => {}),
      closed,
    });
  } catch (error) {
    return Promise.reject(
      new Error(
        `The move's guard process could not start: ${error instanceof Error ? error.message : String(error)}`,
      ),
    );
  }
}
