// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics globalTimers:off
// Plain Node, so a test's stand-in parent process can load it directly.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeSea from "node:sea";
import type * as NodeStream from "node:stream";

/** How long the guard may take to answer each step of its setup. */
const SETUP_WITHIN_MS = 15_000;
const GROUP_CHECK_MS = 50;

/** The first of `paths` this process may run, so nothing is looked up on PATH. */
const fixedProgram = (paths: ReadonlyArray<string>) =>
  paths.find((path) => {
    try {
      NodeFS.accessSync(path, NodeFS.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });

/**
 * How many processes still running, zombies aside, belong to process group `pgid`, without
 * signalling it; `undefined` when that cannot be told.
 */
export const liveGroupMembers = async (
  pgid: number,
  platform: NodeJS.Platform,
): Promise<number | undefined> => {
  if (platform === "linux") {
    let entries: Array<string>;
    try {
      entries = await NodeFS.promises.readdir("/proc");
    } catch {
      return undefined;
    }
    let live = 0;
    for (const entry of entries) {
      if (!/^\d+$/u.test(entry)) continue;
      let stat: string;
      try {
        stat = await NodeFS.promises.readFile(`/proc/${entry}/stat`, "utf8");
      } catch {
        continue;
      }
      // After the command name: state, parent id, process group.
      const [state, , group] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      if (Number(group) === pgid && state !== "Z") live += 1;
    }
    return live;
  }
  const ps = fixedProgram(["/bin/ps", "/usr/bin/ps"]);
  if (ps === undefined) return undefined;
  return new Promise((resolve) =>
    NodeChildProcess.execFile(
      ps,
      ["-A", "-o", "pgid=", "-o", "stat="],
      { env: {}, timeout: SETUP_WITHIN_MS },
      (error, stdout) => {
        if (error) return resolve(undefined);
        resolve(
          stdout
            .split("\n")
            .map((line) => line.trim().split(/\s+/u))
            .filter(([group, state]) => Number(group) === pgid && !state?.startsWith("Z")).length,
        );
      },
    ),
  );
};

/**
 * On macOS and Linux the wrapper starts a supervisor in the engine's process group, or nothing,
 * then `exec`s the engine. The group never empties, so its id stays the engine's, and the
 * supervisor signals it from inside: when the mover says `end`, or when the mover's pipe closes.
 */
const posixLauncher = (sleep: string | undefined) =>
  [
    "(",
    // Its answer goes to the mover, which may be gone; only the final signal may end it.
    "  trap '' PIPE TERM INT HUP",
    "  echo ready >&5",
    '  while read -r cmd <&4; do [ "$cmd" = end ] && kill -s KILL 0; done',
    // The mover is gone: give the engine's shutdown a moment before forcing it.
    "  kill -s TERM 0",
    ...(sleep ? [`  '${sleep}' 5`] : []),
    "  kill -s KILL 0",
    ") </dev/null >/dev/null 2>&1 3>&- &",
    '[ -n "$!" ] || exit 1',
    'exec "$0" "$@" 4<&- 5>&-',
  ].join("\n");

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
    : startPosixGuard(input.unavailable ? "/missing/sh" : "/bin/sh", input.platform);
}

function startPosixGuard(shell: string, platform: NodeJS.Platform): Promise<ParentGuard> {
  try {
    NodeFS.accessSync(shell, NodeFS.constants.X_OK);
  } catch (error) {
    return Promise.reject(
      new Error(
        `The move's guard process could not start: ${error instanceof Error ? error.message : String(error)}`,
      ),
    );
  }
  // A `sleep` at a fixed path, so the supervisor never looks one up; without one it does not wait.
  const launcher = posixLauncher(fixedProgram(["/bin/sleep", "/usr/bin/sleep"]));
  let engine: NodeChildProcess.ChildProcess | undefined;
  let lifeline: (NodeStream.Writable & { unref?: () => void }) | undefined;
  let replies: (NodeStream.Readable & { unref?: () => void }) | undefined;
  let released = false;
  let supervising = false;
  let supervisorGone: Promise<void> = Promise.resolve();
  let supervisorReady: Promise<void> = Promise.resolve();
  let resolveLost: () => void = () => {};
  const lost = new Promise<void>((resolve) => {
    resolveLost = resolve;
  });
  let resolveClosed: () => void = () => {};
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });
  return Promise.resolve({
    spawnEngine: (command, args, options) => {
      const child = NodeChildProcess.spawn(shell, ["-c", launcher, command, ...args], {
        ...options,
        // Descriptor 4 carries the mover's words to the supervisor, 5 its answer back.
        stdio: [0, 1, 2, 3].map((fd) => options.stdio[fd] ?? "ignore").concat("pipe", "pipe"),
        // Its own process group, which the supervisor joins.
        detached: true,
      } as NodeChildProcess.SpawnOptions);
      engine = child;
      child.on("error", () => {});
      const pipes = child.stdio as Array<unknown>;
      lifeline = pipes[4] as NodeStream.Writable;
      replies = pipes[5] as NodeStream.Readable;
      lifeline.on("error", () => {});
      replies.on("error", () => {});
      supervising = true;
      // Read from the start, so its answer is kept and its end is seen.
      replies.setEncoding("utf8");
      let said = "";
      supervisorReady = new Promise<void>((resolve) =>
        replies!.on("data", (chunk: string) => {
          said += chunk;
          if (said.includes("ready\n")) resolve();
        }),
      );
      supervisorGone = new Promise<void>((resolve) => replies!.once("close", () => resolve()));
      void supervisorGone.then(() => {
        supervising = false;
        if (!released) resolveLost();
        resolveClosed();
      });
      return new Promise<GuardedEngine>((resolve, reject) => {
        // The wrapper `exec`s the engine, so its process is the engine's.
        child.once("spawn", () =>
          resolve({
            pid: child.pid!,
            child,
            send: (message) => {
              if (child.connected) child.send(message, () => {});
            },
            exited: goneOf(child).then(() => ({ code: child.exitCode, signal: child.signalCode })),
          }),
        );
        child.once("error", (error) => {
          if (child.pid === undefined) reject(error);
        });
      });
    },
    arm: async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          supervisorReady,
          supervisorGone.then(() => {
            throw new Error("The move's guard process ended before it took charge.");
          }),
          new Promise<void>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error("The move's guard process did not answer.")),
              SETUP_WITHIN_MS,
            );
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
      // Its pipes may not keep this process alive.
      lifeline?.unref?.();
      replies?.unref?.();
    },
    terminate: (withinMs) => {
      const child = engine;
      if (child === undefined) return Promise.resolve(true);
      released = true;
      if (!supervising) {
        // No one is left in the group to end it from inside: the engine itself can still be
        // ended by its id while Node holds it unreaped, but what it started cannot be confirmed.
        child.kill("SIGKILL");
        return Promise.resolve(false);
      }
      const pgid = child.pid!;
      let checks = Math.ceil(withinMs / GROUP_CHECK_MS);
      // Gone once no process in the group runs any more, told without signalling it.
      const emptied = async (): Promise<boolean> => {
        const live = await liveGroupMembers(pgid, platform);
        if (live === 0) return true;
        if (live === undefined || checks-- <= 0) return false;
        await new Promise((resolve) => setTimeout(resolve, GROUP_CHECK_MS));
        return emptied();
      };
      return within(
        new Promise<boolean>((resolve) =>
          lifeline!.write("end\n", (error) => {
            // A supervisor that never heard `end` ended nothing that can be counted on.
            if (error) {
              child.kill("SIGKILL");
              return resolve(false);
            }
            void Promise.all([goneOf(child), supervisorGone])
              .then(emptied)
              .then(resolve);
          }),
        ),
        withinMs,
        false,
      );
    },
    disarm: () => {
      released = true;
      if (engine === undefined) resolveClosed();
      lifeline?.end();
    },
    abandon: () => {
      released = true;
      resolveClosed();
    },
    ended: () => engine !== undefined && !supervising && !released,
    lost,
    closed,
  });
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
