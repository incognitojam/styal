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

/** The engine as the guard started it. */
export interface GuardedEngine {
  /** The engine's own process id. */
  readonly pid: number;
  /** The process the mover talks to and watches: the engine, or on Windows its launcher. */
  readonly child: NodeChildProcess.ChildProcess;
  /** Sends `message` towards the engine; nothing tells whether it arrives. */
  readonly send: (message: NodeChildProcess.Serializable) => void;
  /** Settles once `child` has exited, with the engine's own exit if it was seen. */
  readonly exited: Promise<EngineExit | undefined>;
}

export interface EngineExit {
  readonly code: number | null;
  readonly signal: string | null;
}

export interface ParentGuard {
  /**
   * Starts the engine under the guard. Once called, the engine may run even if this rejects;
   * only `terminate` confirms that it does not.
   */
  readonly spawnEngine: (
    command: string,
    args: ReadonlyArray<string>,
    options: NodeChildProcess.SpawnOptions & { readonly stdio: Array<unknown> },
  ) => Promise<GuardedEngine>;
  /** Resolves once the guard has confirmed it watches `enginePid`. */
  readonly arm: (enginePid: number) => Promise<void>;
  /** Ends the engine and everything it started; resolves whether that was confirmed in time. */
  readonly terminate: (withinMs: number) => Promise<boolean>;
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

/** Settles once `child` has exited or could not start. */
const goneOf = (child: NodeChildProcess.ChildProcess) =>
  new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    child.once("exit", () => resolve());
    child.once("error", () => {
      if (child.pid === undefined) resolve();
    });
  });

/** `promise`, or `fallback` once `ms` have passed. */
const within = <A>(promise: Promise<A>, ms: number, fallback: A) =>
  Promise.race([
    promise,
    new Promise<A>((resolve) => {
      const timer = setTimeout(() => resolve(fallback), ms);
      void promise.then(() => clearTimeout(timer));
    }),
  ]);

/**
 * Starts the guard before the engine exists and resolves once it is in place. Stock stops only
 * when asked, so without it an engine whose mover died would keep running.
 */
export function startParentGuard(input: {
  readonly platform: NodeJS.Platform;
  readonly systemRoot: string | undefined;
  /** The POSIX shell or the Windows kernel32; tests point it elsewhere to see a guard fail. */
  readonly unavailable?: boolean;
  /** Lets tests see Windows refuse to put the engine's launcher in the job. */
  readonly unassignable?: boolean;
  /** Arguments that start the Windows launcher; tests put a misbehaving one in its place. */
  readonly launcher?: ReadonlyArray<string>;
  /** How long the Windows launcher may take to report the engine's start. */
  readonly answerWithinMs?: number;
}): Promise<ParentGuard> {
  return input.platform === "win32"
    ? startWindowsGuard({
        library: input.unavailable ? "t3-missing-kernel32.dll" : "kernel32.dll",
        unassignable: input.unassignable === true,
        launcher: input.launcher,
        answerWithinMs: input.answerWithinMs ?? SETUP_WITHIN_MS,
      })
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
  let engine: NodeChildProcess.ChildProcess | undefined;
  return awaitLine("ready").then(
    () => ({
      spawnEngine: (command, args, options) => {
        const child = NodeChildProcess.spawn("/bin/sh", ["-c", posixLauncher, command, ...args], {
          ...options,
          // The launcher writes to descriptor 4 whatever comes before it.
          stdio: [
            ...options.stdio,
            ...Array.from({ length: Math.max(0, 4 - options.stdio.length) }, () => "ignore"),
            lifeline,
          ],
          // Its own process group, so the whole tree can be ended from its id.
          detached: true,
        } as NodeChildProcess.SpawnOptions);
        engine = child;
        child.on("error", () => {});
        const gone = goneOf(child);
        return new Promise<GuardedEngine>((resolve, reject) => {
          // The wrapper `exec`s the engine, so its process is the engine's.
          child.once("spawn", () =>
            resolve({
              pid: child.pid!,
              child,
              send: (message) => {
                if (child.connected) child.send(message, () => {});
              },
              exited: gone.then(() => ({ code: child.exitCode, signal: child.signalCode })),
            }),
          );
          child.once("error", (error) => {
            if (child.pid === undefined) reject(error);
          });
        });
      },
      terminate: (withinMs) => {
        const child = engine;
        if (child?.pid === undefined) return Promise.resolve(true);
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") return Promise.resolve(false);
        }
        return within(
          goneOf(child).then(() => true),
          withinMs,
          false,
        );
      },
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
const JOB_OBJECT_BASIC_ACCOUNTING_INFORMATION = 1;
// JOBOBJECT_BASIC_ACCOUNTING_INFORMATION, and where its ActiveProcesses sits.
const BASIC_ACCOUNTING_BYTES = 48;
const ACTIVE_PROCESSES_OFFSET = 40;
const TERMINATE_CHECK_MS = 50;

/**
 * On Windows the engine starts through this launcher, run in a process of its own that starts
 * nothing until told to. It starts the engine, passes on the mover's messages, reports the
 * engine's start and exit, and exits only once the engine has.
 * Self-contained, so it also runs as a `node -e` script.
 */
export function engineLauncher(require: NodeJS.Require): void {
  const { spawn } = require("node:child_process") as typeof NodeChildProcess;
  // The mover may be gone, and then there is no one to tell.
  const report = (moveToT3Launcher: object, then: () => void = () => {}) => {
    if (process.connected && process.send) process.send({ moveToT3Launcher }, () => then());
    else then();
  };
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
    let ended = false;
    const end = (last: object, code: number) => {
      if (ended) return;
      ended = true;
      report(last, () => process.exit(code));
    };
    engine.once("spawn", () => report({ started: engine.pid }));
    engine.on("error", (error) => {
      if (engine.pid === undefined) end({ failed: error.message }, 1);
    });
    engine.once("exit", (code, signal) => end({ exited: { code, signal } }, code ?? 1));
    process.on("message", (message: NodeChildProcess.Serializable) => {
      if (engine.connected) engine.send(message, () => {});
    });
  });
}

/** What the launcher tells the mover. */
interface LauncherReport {
  readonly started?: number;
  readonly failed?: string;
  readonly exited?: EngineExit;
}

/**
 * On Windows the guard is a kill-on-close job, allowing no breakaway, that only the launcher
 * joins, before it is told to start the engine. Windows then puts the engine, and all it starts,
 * in the job as each is created. The job ends with this process, or when the guard is released.
 */
function startWindowsGuard(input: {
  readonly library: string;
  readonly unassignable: boolean;
  readonly launcher: ReadonlyArray<string> | undefined;
  readonly answerWithinMs: number;
}): Promise<ParentGuard> {
  const { library, unassignable } = input;
  try {
    const {
      DataType,
      PointerType,
      arrayConstructor,
      createPointer,
      freePointer,
      load,
      open,
      restorePointer,
      unwrapPointer,
    } = requireForFfi("ffi-rs") as typeof import("ffi-rs");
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
    const { BigInt: Handle, External, I32, U32, U8Array } = DataType;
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
      if (unassignable) return false;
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
    const accounting = arrayConstructor({ type: U8Array, length: BASIC_ACCOUNTING_BYTES });
    const activeProcesses = () => {
      const pointer = createPointer({
        paramsType: [accounting],
        paramsValue: [Buffer.alloc(BASIC_ACCOUNTING_BYTES)],
      });
      try {
        const queried = call<number>(
          "QueryInformationJobObject",
          I32,
          [Handle, I32, External, U32, Handle],
          [
            job,
            JOB_OBJECT_BASIC_ACCOUNTING_INFORMATION,
            unwrapPointer(pointer)[0],
            BASIC_ACCOUNTING_BYTES,
            0n,
          ],
        );
        if (!queried) return undefined;
        const [bytes] = restorePointer<typeof U8Array>({
          retType: [accounting],
          paramsValue: pointer,
        });
        return Buffer.from(bytes!).readUInt32LE(ACTIVE_PROCESSES_OFFSET);
      } finally {
        freePointer({
          paramsType: [accounting],
          paramsValue: pointer,
          pointerType: PointerType.RsPointer,
        });
      }
    };
    const launcher =
      input.launcher ??
      (NodeSea.isSea()
        ? ["__move-engine-launcher"]
        : ["-e", `(${engineLauncher.toString()})(require)`]);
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
        if (!open_)
          return Promise.reject(new Error("T3 Code would not be under the move's control."));
        const child = NodeChildProcess.spawn(process.execPath, launcher, {
          ...options,
          stdio: [0, 1, 2].map((fd) => options.stdio[fd] ?? "ignore").concat("ipc"),
          detached: true,
        } as NodeChildProcess.SpawnOptions);
        let exit: EngineExit | undefined;
        let failure = "its launcher did not report it started";
        child.on("error", (error) => {
          if (child.pid === undefined) failure = error.message;
        });
        const gone = goneOf(child);
        let started: (pid: number | undefined) => void = () => {};
        const startedPid = new Promise<number | undefined>((resolve) => {
          started = resolve;
        });
        child.on("message", (message: { moveToT3Launcher?: LauncherReport } | null) => {
          const report = message?.moveToT3Launcher;
          if (report?.started !== undefined) started(report.started);
          if (report?.failed !== undefined) failure = report.failed;
          if (report?.exited !== undefined) exit = report.exited;
        });
        void gone.then(() => started(undefined));
        let joined = false;
        try {
          joined = child.pid !== undefined && assign(child.pid);
        } catch {}
        if (!joined) {
          // It starts nothing until told to, so ending it leaves nothing running.
          if (child.connected) child.disconnect();
          child.kill();
          return gone.then(() => {
            throw new Error(
              child.pid === undefined
                ? `T3 Code could not be started: ${failure}.`
                : "Windows would not put T3 Code under the move's control.",
            );
          });
        }
        child.send({ command, args }, (error: Error | null) => {
          if (error !== null) started(undefined);
        });
        return within(startedPid, input.answerWithinMs, undefined).then((pid) => {
          if (pid === undefined) throw new Error(`T3 Code could not be started: ${failure}.`);
          return {
            pid,
            child,
            send: (message) => {
              if (child.connected) child.send(message, () => {});
            },
            exited: gone.then(() => exit),
          };
        });
      },
      terminate: (withinMs) => {
        if (!open_) return Promise.resolve(false);
        // Windows ends the job's processes after returning; they are gone once none is active.
        return new Promise<boolean>((resolve) => {
          let checks = Math.ceil(withinMs / TERMINATE_CHECK_MS);
          const check = () => {
            try {
              const active = activeProcesses();
              if (active === 0) return resolve(true);
              if (active === undefined || checks-- <= 0) return resolve(false);
            } catch {
              return resolve(false);
            }
            setTimeout(check, TERMINATE_CHECK_MS);
          };
          try {
            call<number>("TerminateJobObject", I32, [Handle, U32], [job, 1]);
          } catch {
            return resolve(false);
          }
          check();
        });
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
