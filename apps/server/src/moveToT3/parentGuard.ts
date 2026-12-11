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
 * Whether process group `pgid` has no process left, as this process's kernel tells it: signal 0
 * delivers nothing. Zombies, members it may not signal, and a reused id all read as still there.
 */
export const groupGone = (pgid: number) => {
  try {
    process.kill(-pgid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
};

/**
 * On macOS and Linux the mover's child is this supervisor, leading a process group of its own.
 * It starts the engine as its child in that group and reaps it, says when it started and how it
 * exited, and ends the group from inside: at once when the mover says `end`, or with a moment's
 * grace when the mover's pipe closes. Then it is the mover's to reap. Builtins only, and `sleep`.
 */
const posixLauncher = (sleep: string | undefined) =>
  [
    '"$0" "$@" 4<&- 5>&- &',
    "stock=$!",
    "exec 3>&-",
    "ending=",
    "trap 'ending=end' USR1",
    "trap 'ending=gone' USR2",
    "trap '' PIPE INT HUP TERM",
    // Reads the mover's pipe and tells this shell, which waits on the engine meanwhile.
    "(",
    '  while read -r cmd <&4; do [ "$cmd" = end ] && { kill -s USR1 $$; exit 0; }; done',
    "  kill -s USR2 $$",
    ") </dev/null >/dev/null 2>&1 5>&- &",
    "reader=$!",
    '[ -n "$reader" ] || kill -s KILL 0',
    "exec 4<&- </dev/null >/dev/null 2>&1",
    'echo "started $stock" >&5',
    'wait "$stock"',
    "status=$?",
    '[ -n "$ending" ] || { echo "exited $status" >&5; wait "$reader"; }',
    'wait "$reader"',
    `[ "$ending" = end ] || { kill -s TERM 0; ${sleep ? `'${sleep}' 5; ` : ""}}`,
    "kill -s KILL 0",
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

/**
 * Once `ready` settles true, checks until `check` passes: `true` if that happens within `withinMs`,
 * else `false`. One deadline covers it all, and no check starts after it.
 */
export const confirmWithin = (withinMs: number, ready: Promise<boolean>, check: () => boolean) => {
  // Checked against the clock too: a stalled event loop can run a check before its timer.
  const end = performance.now() + withinMs;
  let expired = false;
  let next: ReturnType<typeof setTimeout> | undefined;
  return new Promise<boolean>((resolve) => {
    const expire = () => {
      expired = true;
      clearTimeout(next);
      resolve(false);
    };
    const deadline = setTimeout(expire, withinMs);
    const settle = (confirmed: boolean) => {
      clearTimeout(deadline);
      resolve(confirmed);
    };
    const poll = () => {
      if (expired) return;
      if (performance.now() >= end) {
        clearTimeout(deadline);
        return expire();
      }
      if (check()) return settle(true);
      next = setTimeout(poll, GROUP_CHECK_MS);
    };
    void ready.then((ok) => (ok ? poll() : settle(false)));
  });
};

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
  let supervisor: NodeChildProcess.ChildProcess | undefined;
  let lifeline: (NodeStream.Writable & { unref?: () => void }) | undefined;
  let released = false;
  let supervising = false;
  let supervisorGone: Promise<void> = Promise.resolve();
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
        // Descriptor 4 carries the mover's words to the supervisor, 5 its reports back.
        stdio: [0, 1, 2, 3].map((fd) => options.stdio[fd] ?? "ignore").concat("pipe", "pipe"),
        // Its own process group, which the engine joins.
        detached: true,
      } as NodeChildProcess.SpawnOptions);
      supervisor = child;
      let failure = "its supervisor did not report it started";
      child.on("error", (error) => {
        if (child.pid === undefined) failure = error.message;
      });
      const pipes = child.stdio as Array<unknown>;
      lifeline = pipes[4] as NodeStream.Writable;
      const reports = pipes[5] as NodeStream.Readable;
      lifeline.on("error", () => {});
      reports.on("error", () => {});
      supervising = true;
      // Node reaps it, so once it has exited its group holds only what others left unreaped.
      supervisorGone = goneOf(child);
      let started: (pid: number | undefined) => void = () => {};
      const startedPid = new Promise<number | undefined>((resolve) => {
        started = resolve;
      });
      let reportExit: (exit: EngineExit | undefined) => void = () => {};
      const exited = new Promise<EngineExit | undefined>((resolve) => {
        reportExit = resolve;
      });
      void supervisorGone.then(() => {
        supervising = false;
        started(undefined);
        reportExit(undefined);
        if (!released) resolveLost();
        resolveClosed();
      });
      reports.setEncoding("utf8");
      let partial = "";
      reports.on("data", (chunk: string) => {
        const lines = (partial + chunk).split("\n");
        partial = lines.pop()!;
        for (const line of lines) {
          const [word, value] = line.split(" ");
          if (word === "started") started(Number(value));
          if (word === "exited") reportExit({ code: Number(value), signal: null });
        }
      });
      // Its pipes may not keep this process alive; its own exit is what is waited on.
      lifeline.unref?.();
      (reports as NodeStream.Readable & { unref?: () => void }).unref?.();
      return within(startedPid, SETUP_WITHIN_MS, undefined).then((pid) => {
        if (pid === undefined) throw new Error(`T3 Code could not be started: ${failure}.`);
        return {
          pid,
          child,
          send: (message) => {
            if (child.connected) child.send(message, () => {});
          },
          exited,
        };
      });
    },
    terminate: (withinMs) => {
      const child = supervisor;
      if (child === undefined) return Promise.resolve(true);
      released = true;
      // With the supervisor gone, nothing can end the group from inside or tell it ended.
      if (!supervising) return Promise.resolve(false);
      const pgid = child.pid!;
      return confirmWithin(
        withinMs,
        new Promise<boolean>((resolve) =>
          lifeline!.write("end\n", (error) => {
            // A supervisor that never heard `end` ended nothing that can be counted on.
            if (error) return resolve(false);
            void supervisorGone.then(() => resolve(true));
          }),
        ),
        () => groupGone(pgid),
      );
    },
    disarm: () => {
      released = true;
      if (supervisor === undefined) resolveClosed();
      lifeline?.end();
    },
    abandon: () => {
      released = true;
      resolveClosed();
    },
    ended: () => supervisor !== undefined && !supervising && !released,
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
        try {
          call<number>("TerminateJobObject", I32, [Handle, U32], [job, 1]);
        } catch {}
        // Windows ends the job's processes after returning; only an empty job confirms it.
        return confirmWithin(withinMs, Promise.resolve(true), () => {
          try {
            return activeProcesses() === 0;
          } catch {
            return false;
          }
        });
      },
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
