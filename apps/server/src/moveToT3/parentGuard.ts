// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics globalTimers:off
// Plain Node, so a test's stand-in parent process can load it directly.
import * as NodeChildProcess from "node:child_process";
import * as NodeModule from "node:module";
import * as NodeSea from "node:sea";

/** How long the guard may take to answer each step of its setup. */
const SETUP_WITHIN_MS = 15_000;
const GROUP_CHECK_MS = 50;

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

/** The engine as the guard started it. */
export interface GuardedEngine {
  /** The engine's own process id. */
  readonly pid: number;
  /** The process the mover talks to and watches: the engine's launcher. */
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
  /** The Windows kernel32; tests point it elsewhere to see a guard fail. */
  readonly unavailable?: boolean;
  /** Lets tests see Windows refuse to put the engine's launcher in the job. */
  readonly unassignable?: boolean;
  /** Arguments that start the launcher; tests put a misbehaving one in its place. */
  readonly launcher?: ReadonlyArray<string>;
  /** How long the launcher may take to report the engine's start. */
  readonly answerWithinMs?: number;
}): Promise<ParentGuard> {
  const launcher =
    input.launcher ??
    (NodeSea.isSea()
      ? ["__move-engine-launcher"]
      : ["-e", `(${engineLauncher.toString()})(require)`]);
  const answerWithinMs = input.answerWithinMs ?? SETUP_WITHIN_MS;
  return input.platform === "win32"
    ? startWindowsGuard({
        library: input.unavailable ? "t3-missing-kernel32.dll" : "kernel32.dll",
        unassignable: input.unassignable === true,
        launcher,
        answerWithinMs,
      })
    : Promise.resolve(startPosixGuard(launcher, answerWithinMs));
}

/** Starts the launcher, this process's own runtime in a mode of its own, which starts nothing until told to. */
const spawnLauncher = (
  launcher: ReadonlyArray<string>,
  options: NodeChildProcess.SpawnOptions & { readonly stdio: Array<unknown> },
) =>
  NodeChildProcess.spawn(process.execPath, launcher, {
    ...options,
    // On desktop process.execPath is Electron. Its launcher and watcher both evaluate Node code.
    env:
      process.env.ELECTRON_RUN_AS_NODE === "1"
        ? { ...options.env, ELECTRON_RUN_AS_NODE: "1" }
        : options.env,
    stdio: [0, 1, 2].map((fd) => options.stdio[fd] ?? "ignore").concat("ipc"),
    // Its own process group, and on Windows outside Node's own job.
    detached: true,
  } as NodeChildProcess.SpawnOptions);

/** Tells a started launcher to start the engine, and resolves once it reports the engine's id. */
const launch = (
  child: NodeChildProcess.ChildProcess,
  go: {
    readonly command: string;
    readonly args: ReadonlyArray<string>;
    readonly watch?: ReadonlyArray<string>;
  },
  answerWithinMs: number,
  onEnding: () => void = () => {},
): Promise<GuardedEngine> => {
  let failure = "its launcher did not report it started";
  child.on("error", (error) => {
    if (child.pid === undefined) failure = error.message;
  });
  const gone = goneOf(child);
  let started: (pid: number | undefined) => void = () => {};
  const startedPid = new Promise<number | undefined>((resolve) => {
    started = resolve;
  });
  let reportExit: (exit: EngineExit | undefined) => void = () => {};
  const exited = new Promise<EngineExit | undefined>((resolve) => {
    reportExit = resolve;
  });
  child.on("message", (message: { moveToT3Launcher?: LauncherReport } | null) => {
    const report = message?.moveToT3Launcher;
    if (report?.started !== undefined) started(report.started);
    if (report?.failed !== undefined) failure = report.failed;
    if (report?.exited !== undefined) reportExit(report.exited);
    if (report?.ending === true) onEnding();
  });
  void gone.then(() => {
    started(undefined);
    reportExit(undefined);
  });
  child.send(go, (error: Error | null) => {
    if (error !== null) started(undefined);
  });
  return within(startedPid, answerWithinMs, undefined).then((pid) => {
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
};

/**
 * On macOS and Linux the launcher leads a process group of its own: it starts a watcher, then the
 * engine, both its children in that group, reaps them, and ends the group from inside, at once on
 * `end` or with a moment's grace once this process is gone. Then it is this process's to reap.
 */
function startPosixGuard(launcher: ReadonlyArray<string>, answerWithinMs: number): ParentGuard {
  let supervisor: NodeChildProcess.ChildProcess | undefined;
  let released = false;
  // The launcher said it was ending the group: its exit after that is not a loss.
  let ending = false;
  let lostIt = false;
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
  return {
    spawnEngine: (command, args, options) => {
      const child = spawnLauncher(launcher, options);
      supervisor = child;
      supervising = true;
      // Node reaps it, so once it has exited its group holds only what others left unreaped.
      supervisorGone = goneOf(child);
      void supervisorGone.then(() => {
        supervising = false;
        if (!ending && !released) {
          lostIt = true;
          resolveLost();
        }
        resolveClosed();
      });
      return launch(child, { command, args, watch: launcher }, answerWithinMs, () => {
        ending = true;
      });
    },
    terminate: (withinMs) => {
      const child = supervisor;
      if (child === undefined) return Promise.resolve(true);
      const pgid = child.pid!;
      // With the supervisor gone, the group can only be found to be empty, never ended.
      if (!supervising)
        return confirmWithin(withinMs, Promise.resolve(true), () => groupGone(pgid));
      return confirmWithin(
        withinMs,
        new Promise<boolean>((resolve) => {
          if (!child.connected) return resolve(false);
          child.send({ moveToT3Launcher: "end" }, (error: Error | null) => {
            // A supervisor that never heard `end` ended nothing that can be counted on.
            if (error !== null) return resolve(false);
            void supervisorGone.then(() => resolve(true));
          });
        }),
        () => groupGone(pgid),
      );
    },
    disarm: () => {
      released = true;
      if (supervisor === undefined) resolveClosed();
      else if (supervisor.connected) supervisor.disconnect();
    },
    abandon: () => {
      released = true;
      resolveClosed();
    },
    ended: () => lostIt,
    lost,
    closed,
  };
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
 * The engine starts through this launcher, run in a process of its own that starts nothing until
 * told to. It starts the engine, passes on the mover's messages, and reports the engine's start
 * and its exit code or signal. On Windows it then exits; given a group to watch, it leads that
 * group until told to end it. Self-contained, so it also runs as a `node -e` script.
 */
export function engineLauncher(require: NodeJS.Require): void {
  const { spawn } = require("node:child_process") as typeof NodeChildProcess;
  // The mover may be gone, and then there is no one to tell.
  const report = (moveToT3Launcher: object, then: () => void = () => {}) => {
    if (process.connected && process.send) process.send({ moveToT3Launcher }, () => then());
    else then();
  };
  const ignoreEndings = () => {
    for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(signal, () => {});
  };
  const exitOf = (child: NodeChildProcess.ChildProcess) =>
    new Promise<void>((resolve) => {
      if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null)
        return resolve();
      child.once("exit", () => resolve());
    });
  const within = (promise: Promise<unknown>, ms: number) =>
    Promise.race([
      promise.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms)),
    ]);
  // A watcher in the group: if the launcher that started it goes, it ends the group.
  if (process.env.T3_MOVE_LAUNCHER_WATCH === "1") {
    ignoreEndings();
    process.on("message", () => {});
    process.once("disconnect", () => process.kill(0, "SIGKILL"));
    // Only now does losing the launcher end the group.
    process.send?.({ watching: true });
    return;
  }
  let started = false;
  // Told to end before the engine started, or lost the mover then.
  let stopping = false;
  let endGroup: ((graceMs: number) => void) | undefined;
  process.once("disconnect", () => {
    if (!started) process.exit(1);
    if (endGroup) endGroup(5_000);
    else stopping = true;
  });
  process.once(
    "message",
    async (go: { command: string; args: Array<string>; watch?: Array<string> }) => {
      started = true;
      let engine: NodeChildProcess.ChildProcess | undefined;
      process.on("message", (message: NodeChildProcess.Serializable) => {
        const control = (message as { moveToT3Launcher?: unknown } | null)?.moveToT3Launcher;
        if (control === "end") {
          // Said before anything is ended, so a launcher lost after it was told reads as such.
          report({ ending: true });
          if (endGroup) endGroup(0);
          else stopping = true;
          return;
        }
        if (engine?.connected) engine.send(message, () => {});
      });
      let watcher: NodeChildProcess.ChildProcess | undefined;
      if (go.watch !== undefined) {
        ignoreEndings();
        // In place before the engine starts, so the engine never runs without it.
        const groupWatcher = spawn(process.execPath, go.watch, {
          stdio: ["ignore", "ignore", "ignore", "ipc"],
          env: { ...process.env, T3_MOVE_LAUNCHER_WATCH: "1" },
        });
        groupWatcher.on("error", () => {});
        const watching = await new Promise<boolean>((resolve) => {
          const timer = setTimeout(() => resolve(false), 15_000);
          groupWatcher.once("message", (message: { watching?: boolean } | null) => {
            clearTimeout(timer);
            resolve(message?.watching === true);
          });
          groupWatcher.once("exit", () => {
            clearTimeout(timer);
            resolve(false);
          });
        });
        if (!watching || stopping || !process.connected) {
          groupWatcher.kill("SIGKILL");
          await within(exitOf(groupWatcher), 5_000);
          report({ failed: watching ? "it was stopped first" : "its watcher did not start" }, () =>
            process.exit(1),
          );
          return;
        }
        watcher = groupWatcher;
      }
      delete process.env.ELECTRON_RUN_AS_NODE;
      const child = spawn(go.command, go.args, {
        stdio: ["inherit", "inherit", "inherit", "ipc"],
        detached: go.watch === undefined,
        windowsHide: true,
      });
      engine = child;
      if (watcher !== undefined) {
        const groupWatcher = watcher;
        let ending = false;
        // Reaps the engine and then the watcher, so the group is left with no one else's zombies,
        // then signals what is left of it, this launcher included, from inside. The watcher stays
        // until the engine is reaped, so until then another member would end the group; each wait
        // has a deadline, and the group is signalled when it passes.
        endGroup = (graceMs) => {
          if (ending) return;
          ending = true;
          void (async () => {
            if (graceMs > 0) {
              process.kill(0, "SIGTERM");
              await within(exitOf(child), graceMs);
            }
            child.kill("SIGKILL");
            // Unreaped in time: ended with the group while the watcher still stands by.
            if (!(await within(exitOf(child), 5_000))) return process.kill(0, "SIGKILL");
            groupWatcher.kill("SIGKILL");
            await within(exitOf(groupWatcher), 5_000);
            process.kill(0, "SIGKILL");
          })();
        };
        // A watcher lost while the engine runs leaves no one else to end the group.
        groupWatcher.once("exit", () => endGroup?.(0));
      }
      child.once("spawn", () => report({ started: child.pid }));
      child.on("error", (error) => {
        if (child.pid !== undefined) return;
        report({ failed: error.message }, () => (endGroup ? endGroup(0) : process.exit(1)));
      });
      child.once("exit", (code, signal) =>
        report({ exited: { code, signal } }, () => {
          if (endGroup === undefined) process.exit(code ?? 1);
        }),
      );
      if (stopping) endGroup?.(process.connected ? 0 : 5_000);
    },
  );
}

/** What the launcher tells the mover. */
interface LauncherReport {
  readonly started?: number;
  readonly failed?: string;
  readonly exited?: EngineExit;
  readonly ending?: boolean;
}

/**
 * On Windows the guard is a kill-on-close job, allowing no breakaway, that only the launcher
 * joins, before it is told to start the engine. Windows then puts the engine, and all it starts,
 * in the job as each is created. The job ends with this process, or when the guard is released.
 */
function startWindowsGuard(input: {
  readonly library: string;
  readonly unassignable: boolean;
  readonly launcher: ReadonlyArray<string>;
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
        const child = spawnLauncher(input.launcher, options);
        const gone = goneOf(child);
        let joined = false;
        try {
          joined = child.pid !== undefined && assign(child.pid);
        } catch {}
        if (!joined) {
          child.on("error", () => {});
          // It starts nothing until told to, so ending it leaves nothing running.
          if (child.connected) child.disconnect();
          child.kill();
          return gone.then(() => {
            throw new Error(
              child.pid === undefined
                ? "T3 Code could not be started: its launcher did not start."
                : "Windows would not put T3 Code under the move's control.",
            );
          });
        }
        return launch(child, { command, args }, input.answerWithinMs);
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
