// @effect-diagnostics nodeBuiltinImport:off - Electron runs the bundled CLI as Node and streams its progress.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeUtil from "node:util";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Electron from "electron";

import { ElectronWindow } from "../electron/ElectronWindow.ts";
import { isNightlyDesktopVersion } from "../updates/updateChannels.ts";
import { DesktopState } from "./DesktopState.ts";
import { DesktopShutdown } from "./DesktopShutdown.ts";
import type { DesktopEnvironment } from "./DesktopEnvironment.ts";

type Home = Pick<
  DesktopEnvironment["Service"],
  "baseDir" | "stateDir" | "homeDirectory" | "backendEntryPath" | "installVariant"
>;

export function moveMode(
  flag: string | undefined,
  home: Pick<
    DesktopEnvironment["Service"],
    "baseDir" | "stateDir" | "installVariant" | "isPackaged" | "appVersion"
  >,
  settings: { localEnvironmentEnabled: boolean; wslOnly: boolean; wslBackendEnabled: boolean },
  previewBuild = false,
  releaseBuild: false | "nightly" | "recovery" = false,
) {
  if (flag === undefined) {
    if (releaseBuild && home.isPackaged && home.installVariant === "production") {
      // Stable shares nightly’s home and must still handle Undo and interrupted moves.
      if (releaseBuild === "recovery" || !isNightlyDesktopVersion(home.appVersion))
        return "recovery";
    } else if (!previewBuild || home.installVariant !== "preview") return "off";
  } else if (flag !== "1") return "off";
  if (!settings.localEnvironmentEnabled || (settings.wslOnly && settings.wslBackendEnabled))
    return "other";
  return NodePath.isAbsolute(home.baseDir) &&
    home.stateDir === NodePath.join(home.baseDir, "userdata")
    ? "local"
    : "off";
}

export function moveLaunch(
  home: Pick<Home, "baseDir" | "stateDir" | "installVariant">,
  mode: "local" | "other" | "recovery" = "local",
) {
  const journal = NodePath.join(home.baseDir, "move-to-t3-journal.json");
  const marked = NodeFS.existsSync(NodePath.join(home.stateDir, "moved-to-t3.json"));
  if (NodeFS.existsSync(journal)) {
    try {
      const record = JSON.parse(NodeFS.readFileSync(journal, "utf8"));
      if (marked && record.phase === "moved" && typeof record.t3Home === "string")
        return { kind: "moved", destination: record.t3Home } as const;
    } catch {
      // Let the mover diagnose a damaged journal before styal opens the home.
    }
    return { kind: "recover" } as const;
  }
  if (marked) return { kind: "recover" } as const;
  if (mode === "recovery") return { kind: "start" } as const;
  if (mode === "other") return { kind: "other" } as const;
  if (!NodeFS.existsSync(NodePath.join(home.stateDir, "statev2.sqlite"))) {
    if (NodeFS.existsSync(NodePath.join(home.stateDir, "state.sqlite")))
      return { kind: "upgrade" } as const;
    if (home.installVariant === "preview") return { kind: "setup" } as const;
    return { kind: "start" } as const;
  }
  return { kind: "offer" } as const;
}

export const moveMenuLabel = "Restart to move to T3 Code…";

const undoScope =
  "Undo restores the previous app data folders. Project files, Git history and provider conversations stay as they are. If you delete or rewind a thread in T3 Code, some earlier diffs and restore points may be unavailable in styal after Undo.";

const changes = `Projects, threads (including archives), message attachments and provider settings carry over. Worktrees stay in place. Grok threads are read-only.

Some images from past tool runs may no longer display. File previews need the original files. Some styal notifications, report dismissals and past pull request details don’t transfer.

Pair devices and link computers again. Re-enable scheduled tasks and automation, restart watches and recreate shortcuts. Set up external secrets again. styal Link and coordinator instructions don’t transfer.`;

const steps = [
  "Copying your data",
  "Converting projects and threads",
  "Checking the copy",
  "Starting T3 Code once to verify the copy",
  "Finishing checks and switching to T3 Code",
];

function moverArgs(home: Pick<Home, "backendEntryPath" | "baseDir">) {
  return [home.backendEntryPath, "move-to-t3", "--base-dir", home.baseDir];
}
const moverOptions = () => ({
  env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
  windowsHide: true,
});

type History = {
  projects: number;
  threads: number;
  turns: number;
  first: string | null;
  legacy: number;
};

export function farewellPages(profile: string, state: MoveState) {
  const intro = NodePath.join(profile, "move-intro-seen");
  const history = NodePath.join(profile, "move-history-seen");
  return {
    intro:
      state.kind !== "unavailable" &&
      state.kind !== "start" &&
      state.kind !== "recover" &&
      state.kind !== "moved" &&
      !NodeFS.existsSync(intro)
        ? intro
        : undefined,
    history:
      state.kind === "offer" ? { marker: history, seen: NodeFS.existsSync(history) } : undefined,
  };
}

async function checkMove(home: Home, signal: AbortSignal) {
  const { stdout } = await NodeUtil.promisify(NodeChildProcess.execFile)(
    process.execPath,
    [...moverArgs(home), "--desktop-check"],
    { ...moverOptions(), signal },
  );
  const check: {
    readiness: "upgrade" | "ready" | "empty" | "unavailable";
    existing?: string;
  } = JSON.parse(stdout);
  return check;
}

// A killed SQLite reader cannot run its own finally. Only reclaim a marked attempt of a dead desktop.
function comparisonDirectory(profile: string) {
  for (const entry of NodeFS.readdirSync(profile, { withFileTypes: true })) {
    const match = /^move-comparison-(\d+)-[a-zA-Z0-9]{6}$/.exec(entry.name);
    if (!entry.isDirectory() || !match) continue;
    const dir = NodePath.join(profile, entry.name);
    try {
      process.kill(Number(match[1]), 0);
    } catch (error) {
      if (
        (error as NodeJS.ErrnoException).code === "ESRCH" &&
        NodeFS.lstatSync(NodePath.join(dir, ".scan"), { throwIfNoEntry: false })?.isFile()
      )
        NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  }
  const dir = NodeFS.mkdtempSync(NodePath.join(profile, `move-comparison-${process.pid}-`));
  NodeFS.writeFileSync(NodePath.join(dir, ".scan"), "", { flag: "wx" });
  return dir;
}

const comparisonTimeout = new Error(
  "The comparison timed out. Large histories can take several minutes.",
);

export function startHistory(
  home: Pick<Home, "backendEntryPath" | "baseDir">,
  signal: AbortSignal,
  comparison?: { profile: string; timeout?: number },
) {
  signal.throwIfAborted();
  const tmp = comparison ? comparisonDirectory(comparison.profile) : undefined;
  const options = moverOptions();
  const request = NodeUtil.promisify(NodeChildProcess.execFile)(
    process.execPath,
    [...moverArgs(home), comparison ? "--desktop-missing" : "--desktop-history"],
    {
      ...options,
      env: tmp ? { ...options.env, TMPDIR: tmp, TEMP: tmp, TMP: tmp } : options.env,
      timeout: comparison ? 0 : 30_000,
      killSignal: "SIGKILL",
    },
  );
  // execFile's signal option sends SIGTERM even with killSignal set. SQLite can block its handler.
  const { child } = request;
  const stop = () => {
    if (child.exitCode === null && child.signalCode === null && !child.killed)
      child.kill("SIGKILL");
  };
  signal.addEventListener("abort", stop, { once: true });
  child.once("close", () => signal.removeEventListener("abort", stop));
  if (!tmp) return request;
  const deadline = AbortSignal.timeout(comparison?.timeout ?? 300_000);
  deadline.addEventListener("abort", stop, { once: true });
  const closed = new Promise<void>((resolve) =>
    child.once("close", () => {
      deadline.removeEventListener("abort", stop);
      resolve();
    }),
  );
  return Object.assign(
    request
      .catch((cause: unknown) => {
        if (deadline.aborted && !signal.aborted) throw comparisonTimeout;
        throw cause;
      })
      .finally(async () => {
        await closed;
        NodeFS.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
      }),
    { child },
  );
}

async function readHistory(home: Home, signal: AbortSignal) {
  const { stdout } = await startHistory(home, signal);
  const result: { history?: History } = JSON.parse(stdout);
  return result.history;
}

async function readMissing(home: Home, signal: AbortSignal) {
  const { stdout } = await startHistory(home, signal, {
    profile: Electron.app.getPath("userData"),
  });
  const result: { threads: number; projects: number; token: string } | { reason: string } =
    JSON.parse(stdout);
  if ("reason" in result) return { reason: `Comparison stopped (${result.reason}).` };
  if (
    !Number.isSafeInteger(result.threads) ||
    result.threads < 0 ||
    !Number.isSafeInteger(result.projects) ||
    result.projects < 0 ||
    (result.threads > 0 && (!result.projects || !/^[a-f0-9]{192}$/.test(result.token)))
  )
    return null;
  return result;
}

async function runMover(
  home: Home,
  undo: boolean,
  consent: boolean,
  historyToken: string,
  log: (line: string) => void,
  progress: (step: number) => void,
) {
  const undoLines: string[] = [];
  const error = await new Promise<string>((resolve) => {
    const child = NodeChildProcess.spawn(
      process.execPath,
      [
        ...moverArgs(home),
        "--desktop-move",
        ...(historyToken ? ["--history-token", historyToken] : []),
        ...(undo ? ["--undo"] : consent ? ["--set-aside-t3-data"] : []),
      ],
      {
        ...moverOptions(),
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    NodeReadline.createInterface({ input: child.stdout }).on("line", (line) => {
      log(line);
      if (undo) undoLines.push(line);
      if (line.startsWith("Downloading the T3 Code")) progress(-1);
      if (line.startsWith("Staging in ")) progress(0);
      if (line === "Converting projects and threads.") progress(1);
      if (line.startsWith("Converted:")) progress(2);
      if (line.startsWith("Carried attachments")) progress(3);
      if (line.startsWith("Checking the upgraded copy")) progress(4);
    });
    child.once("error", (cause) => {
      log(cause.message);
      resolve(cause.message);
    });
    child.once("close", (code, signal) => {
      const detail = stderr.trim();
      if (detail) log(detail);
      if (code === 0) return resolve("");
      if (detail && !/^\s+at /m.test(detail)) return resolve(detail);
      log(signal ? `Mover stopped by ${signal}.` : `Mover exited with code ${code}.`);
      resolve(
        "The mover stopped unexpectedly. Keep both data folders and restart styal to check the move.",
      );
    });
  });
  return { error, undoLines };
}

export const offerMove = Effect.fn("desktop.offerMove")(function* (
  home: Home,
  mode: "local" | "other" | "recovery",
) {
  const state = moveLaunch(home, mode);
  if (state.kind === "start") return true;
  const windows = yield* ElectronWindow;
  const win = yield* windows.create(
    {
      width: 600,
      height: 520,
      minWidth: 490,
      minHeight: 380,
      show: false,
      title: "Move to T3 Code",
      autoHideMenuBar: true,
      webPreferences: { sandbox: true },
    },
    { auxiliary: true },
  );
  const shutdown = yield* DesktopShutdown;
  return yield* presentMove(home, win, state).pipe(
    Effect.raceFirst(shutdown.awaitRequest.pipe(Effect.as(false))),
  );
});

type MoveState = ReturnType<typeof moveLaunch> | { kind: "unavailable" };

const presentMove = Effect.fn("desktop.presentMove")(function* (
  home: Home,
  win: Electron.BrowserWindow,
  state: MoveState,
) {
  const display = (text: string) =>
    text.replaceAll(home.homeDirectory + NodePath.sep, "~" + NodePath.sep);
  const quit = () => Electron.app.quit();
  win.once("closed", quit);
  const desktop = yield* DesktopState;
  Electron.Menu.setApplicationMenu(
    (yield* HostProcess.Platform) === "darwin"
      ? Electron.Menu.buildFromTemplate([
          { role: "appMenu" },
          { label: "Edit", submenu: [{ role: "copy" }, { role: "selectAll" }] },
        ])
      : null,
  );
  const html = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
  <style>
  :root{color-scheme:light dark;font:15px/1.5 system-ui}
  body{margin:0;padding:22px 26px;box-sizing:border-box;height:100vh;display:flex;flex-direction:column}
  header{display:flex;align-items:center;gap:8px;font-size:13px;font-weight:650;color:light-dark(#636363,#aaa)}
  main{white-space:pre-wrap;overflow-wrap:anywhere;color:light-dark(#444,#ccc)}
  footer{display:flex;flex-wrap:wrap;flex-shrink:0;gap:10px;justify-content:end;margin-top:auto;padding-top:16px}
  button{font:500 14px system-ui;border:1px solid #8886;border-radius:8px;background:transparent;padding:9px 16px;cursor:pointer}
  button:hover{background:#8882}button:last-child{background:CanvasText;color:Canvas}button:last-child:hover{opacity:.85}
  ol{list-style:none;padding:0;margin:12px 0 0;color:light-dark(#666,#aaa)}li.active{font-weight:650;color:CanvasText}
  footer:empty{display:none}
  details{margin-top:14px;flex:none}
  details[open]:not([hidden]){display:flex;flex-direction:column;flex:1 0 90px;min-height:0}
  details::details-content{flex:1;min-height:0}
  summary{font-size:13px;font-weight:600;cursor:pointer;width:fit-content}
  summary::marker{color:light-dark(#206b74,#81d6cf)}
  pre{box-sizing:border-box;margin:6px 0 0;height:calc(100% - 6px);overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;
    border:1px solid #8884;border-radius:8px;padding:8px 12px;font:12px/1.5 ui-monospace,monospace;
    color:light-dark(#354447,#c4d3d4);background:light-dark(#f5f7f7,#1a2021)}
  svg{color:light-dark(#206b74,#81d6cf)}
  h1{font-size:26px;line-height:1.2;letter-spacing:-.7px;margin:15px 0}
  h1:focus{outline:none}
  section{overflow:auto;overflow-wrap:anywhere}
  section:focus-visible{outline:2px solid Highlight;outline-offset:3px}
  dl{margin:18px 0 0;padding:5px 16px;background:#17282b;color:#f0f6f3;border-radius:10px}
  dl div{display:flex;align-items:center;gap:14px;padding:9px 0}
  dl div+div{border-top:1px solid #ffffff26}
  dt{display:flex;flex:1;align-items:center;gap:14px}
  dt:after{content:"";flex:1;border-bottom:2px dotted #ffffff40}
  dd{margin:0;display:flex;gap:2px;color:#ffd394;font:bold 20px/30px ui-monospace,monospace}
  .number{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
  dd [aria-hidden]{user-select:none;width:20px;text-align:center;border-radius:3px;background:linear-gradient(#384749 49%,#152327 49% 53%,#304144 53%)}
  small{display:block;margin-top:12px;color:light-dark(#546266,#b3c4c6)}
  @media(max-width:560px){footer:has(button:nth-child(4)) button{padding-inline:8px}}
  @media(max-height:400px){body{padding:14px 18px}main,ol{line-height:1.35}button{padding:9px 12px}
    body:has(details[open]:not([hidden])) h1{margin:7px 0}details{margin-top:8px}}
  </style><header><svg aria-hidden="true" width="42" height="24" viewBox="0 0 42 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
  <path d="M3 3h15v3H3zM3 18h15v3H3zM5 6v12m11-12v12M5 11l11-4M5 15l11-4M8 18l8-3c8-2 8 8 15 4s-1-10-2-4 7 4 11 0"/></svg>styal → T3 Code${home.installVariant === "preview" ? " · Preview" : ""}</header><h1 tabindex="-1"></h1><section><main aria-live="polite" aria-atomic="true"></main><ol hidden aria-live="polite"></ol></section>
  <details hidden open><summary>Move log</summary><pre role="log" aria-live="off" aria-label="Move log" tabindex="0"></pre></details><footer></footer>`;
  yield* Effect.promise(() =>
    win.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(html)),
  );
  win.show();
  yield* Effect.promise(() =>
    win.webContents.executeJavaScript(`(()=>{
      const details=document.querySelector("details");
      const output=document.querySelector("pre");
      const reveal=()=>{output.scrollTop=output.scrollHeight};
      new ResizeObserver(reveal).observe(output);
      window.appendLog=text=>{
        details.hidden=false;
        const follow=output.scrollHeight-output.clientHeight-output.scrollTop<2;
        output.append(text);
        if(follow)reveal();
      };
    })()`),
  );
  let pending = "";
  const log = (line: string) => {
    if (!pending)
      queueMicrotask(() => {
        void win.webContents.executeJavaScript(
          `window.appendLog(${JSON.stringify(display(pending))})`,
        );
        pending = "";
      });
    pending += line + "\n";
  };
  const remember = (path: string) => {
    try {
      NodeFS.writeFileSync(path, "", { flag: "wx" });
    } catch {
      // A read-only profile must still be able to move.
    }
  };
  let reviewingStats = false;
  const render = async (
    title: string,
    detail: string,
    buttons: string[],
    step?: number,
    board?: History,
    seen?: string,
  ): Promise<string> => {
    await win.webContents.executeJavaScript(`((title,detail,buttons,step,board)=>{
      document.querySelector("h1").textContent=title;
      const main=document.querySelector("main");
      main.textContent=detail;
      document.querySelector("details").hidden=${reviewingStats}||!document.querySelector("pre").textContent;
      const section=document.querySelector("section");
      section.scrollTop=0;
      if(!step || step===1)document.querySelector("h1").focus();
      if(board){
        const list=document.createElement("dl");
        for(const [label,count] of [["Projects",board.projects],["Threads",board.threads],["Turns you started",board.turns]]){
          if(!count)continue;
          const row=document.createElement("div");
          const term=document.createElement("dt");
          term.textContent=label;
          const value=document.createElement("dd");
          const number=document.createElement("span");
          number.className="number";
          number.textContent=count.toLocaleString();
          value.append(number);
          for(const digit of number.textContent){
            const tile=document.createElement("span");
            tile.setAttribute("aria-hidden","true");
            tile.textContent=digit;
            value.append(tile);
          }
          row.append(term,value);
          list.append(row);
        }
        const note=document.createElement("small");
        const first=new Date(board.first);
        note.textContent=board.first && first<=new Date() ? "Your first recorded app turn · "+first.toLocaleDateString(undefined,{dateStyle:"long"}) : "";
        main.append(list,note);
      }
      const list=document.querySelector("ol");
      list.hidden=!step;
      list.replaceChildren();
      if(step) ${JSON.stringify(steps)}.forEach((name,i)=>{
        const row=document.createElement("li");
        row.textContent=(i+1<step?"✓ ":i+1+". ")+name;
        if(i+1===step){row.className="active";row.setAttribute("aria-current","step")}
        list.append(row);
      });
      const footer=document.querySelector("footer");
      footer.replaceChildren();
      if(!buttons.length)return "";
      window.choice=new Promise(resolve=>buttons.forEach(label=>{
        const button=document.createElement("button");
        button.textContent=label;
        if(label==="View stats" || (label==="Skip" && buttons.length===1))button.style.marginRight="auto";
        button.onclick=()=>resolve(label);
        footer.append(button);
      }));
    })(...${JSON.stringify([title, detail, buttons, step, board])})`);
    if (seen) remember(seen);
    return buttons.length ? win.webContents.executeJavaScript("window.choice") : "";
  };
  const show = (title: string, detail: string, buttons: string[], seen?: string) =>
    Effect.promise(() => render(title, detail, buttons, undefined, undefined, seen));
  const start = () => {
    // Closing the only window quits Electron on Linux and Windows.
    win.off("closed", quit);
    win.hide();
    Electron.app.once("browser-window-created", () => win.destroy());
    return true;
  };
  const customHome = (yield* HostProcess.Environment).T3CODE_HOME?.trim();
  const dest = NodePath.join(home.homeDirectory, ".t3");
  const preview = home.installVariant === "preview";
  let existing: string | undefined;
  let ready = false;
  if (state.kind === "offer") {
    yield* Effect.promise(() => render("Move to T3 Code", "Checking your data…", []));
    const check = yield* Effect.promise((signal) => checkMove(home, signal).catch(() => null));
    if (check?.readiness === "upgrade") state = { kind: "upgrade" };
    else if (check?.readiness === "empty" && preview) state = { kind: "setup" };
    else if (check?.readiness === "ready" || check?.readiness === "empty") {
      existing = check.existing;
      ready = check.readiness === "ready";
    } else state = { kind: "unavailable" };
  }
  const pages = farewellPages(Electron.app.getPath("userData"), state);
  if (pages.intro) {
    const choice = yield* show(
      "One last stop.",
      "We’re no longer developing styal in its current form. We’ve loved building it, and we’re glad you came along.\n\nWe built this tool to help you move your projects, conversations, attachments and provider settings to T3 Code. You can see what changes before you decide." +
        (preview
          ? "\n\nThis preview uses its own data. Your regular styal history stays separate."
          : ""),
      ["Maybe later", "Let’s go"],
      pages.intro,
    );
    if (choice === "Maybe later") return start();
  }
  const showHistory = Effect.fn("desktop.showMoveHistory")(function* (marker?: string) {
    const history = yield* Effect.promise((signal) =>
      readHistory(home, signal).catch(() => undefined),
    ).pipe(
      Effect.raceFirst(
        show("A look back", "Counting your local history…", ["Skip"]).pipe(
          Effect.as("skip" as const),
        ),
      ),
    );
    if (!history || history === "skip") {
      if (marker) remember(marker);
      else if (!history)
        yield* show(
          "Stats unavailable",
          "There are no counts to show right now. You can try again or move without them.",
          ["Back"],
        );
    } else {
      const detail =
        (preview ? "This preview" : "This profile") +
        " on this computer, including archives." +
        (history.legacy
          ? history.turns
            ? " The turn count excludes imported messages."
            : " Older conversations don’t tell us which turns you started."
          : " Only turns you started in the app are counted.");
      for (;;) {
        const answer = yield* Effect.promise(() =>
          render(
            "We’ve been busy together.",
            detail,
            ["What changes", marker ? "Continue" : "Back"],
            undefined,
            history,
            marker,
          ),
        );
        if (answer !== "What changes") break;
        yield* show("What changes", changes, ["Back"]);
      }
    }
  });
  const stats = ready ? pages.history : undefined;
  if (stats && !stats.seen) yield* showHistory(stats.marker);
  const promptWithStats = Effect.fn("desktop.promptWithMoveStats")(function* (
    title: string,
    detail: string,
    buttons: string[],
  ) {
    if (!stats || state.kind !== "offer") return yield* show(title, detail, buttons);
    for (;;) {
      const answer = yield* show(title, detail, ["View stats", ...buttons]);
      if (answer !== "View stats") return answer;
      reviewingStats = true;
      yield* showHistory();
      reviewingStats = false;
    }
  });
  if (state.kind === "other") {
    yield* show(
      "Move on the computer that holds your data",
      "This app uses a remote or WSL environment. Quit styal before moving. In each remote computer or WSL distribution, use its updated styal app or the move-to-t3 subcommand in a separate terminal. Set --base-dir and --t3-home to that environment’s styal and T3 Code homes. Pair it again in T3 Code.",
      ["Open styal"],
    );
    return start();
  }
  const destination = display(customHome || dest);
  const source = display(home.baseDir);
  const target = customHome
    ? `Your configured T3 Code folder is ${destination}.`
    : `Moving writes to your real T3 Code folder (${destination}).`;
  const alt = (yield* HostProcess.Platform) === "darwin" ? "" : " Press Alt if the menu is hidden.";
  if (state.kind === "upgrade") {
    yield* show(
      preview ? "Finish preparing the preview" : "Open styal to finish updating",
      (preview
        ? "Open the preview so styal can prepare your project settings and import any older threads. Wait until your projects and threads open normally."
        : "Before moving to T3 Code, let styal update your projects and import older threads. Leave it open until your old threads open normally.") +
        `\n\nThen choose Help → ${moveMenuLabel} or reopen ${preview ? "the preview" : "styal"}.${alt}`,
      [preview ? "Open preview" : "Open styal"],
    );
    return start();
  }
  if (state.kind === "unavailable") {
    yield* show(
      "Couldn’t check your data",
      "Open styal to check your projects and settings. If the problem persists, keep both data folders and ask for help before moving.",
      ["Open styal"],
    );
    return start();
  }
  for (;;) {
    let undo = false;
    let consent = false;
    let historyToken = "";
    if (state.kind === "moved") {
      const launch =
        state.destination === dest
          ? "Open T3 Code."
          : `Open T3 Code with T3CODE_HOME set to ${display(state.destination)}.`;
      const answer = yield* show(
        "You’ve arrived.",
        `Your data is ready in T3 Code. ${launch} Pair devices, reconnect other computers and review paused tasks and automation. Undo restores only the previous app data folders.\n\nThank you for sharing your ideas and putting up with the occasional broken nightly. It’s been a pleasure building this for you.\n\nThanks for travelling with styal. 🧵`,
        ["Undo the move", "Quit", "Get T3 Code"],
      );
      if (answer === "Quit") return false;
      if (answer === "Get T3 Code") {
        yield* Effect.promise(() =>
          Electron.shell
            .openExternal("https://t3.codes/download")
            .catch(() =>
              render("Open this address in your browser", "https://t3.codes/download", ["Back"]),
            ),
        );
        continue;
      }
      if (
        (yield* show(
          "Go back to styal?",
          `Quit T3 Code first. Its current app data stays in a separate folder and won’t merge into styal.\n\n${undoScope}`,
          ["Cancel", "Undo"],
        )) !== "Undo"
      )
        continue;
      undo = true;
    } else if (state.kind === "recover") {
      if (
        (yield* show(
          "The move needs attention",
          `Quit T3 Code, then undo the interrupted move before opening styal.\n\n${undoScope}`,
          ["Quit", "Undo"],
        )) !== "Undo"
      )
        return false;
      undo = true;
    } else {
      const setup = state.kind === "setup";
      const intro = preview
        ? `You’re moving preview data (${source}). Your regular styal history stays separate. ${target}`
        : `styal is ending. Move local projects and threads from ${source} to ${destination}.`;
      const answer = yield* promptWithStats(
        "Move to T3 Code",
        setup
          ? `This preview has its own history. Your regular styal projects stay separate. There’s no preview project to move yet.\n\nOpen the preview and choose Add project → Local folder to add a test folder. You can start without an agent. Then reopen the preview or choose Help → ${moveMenuLabel}${alt}\n\n${target} Use a separate test account.`
          : `${intro}\n\n${undoScope}\n\nSave drafts, finish work and quit T3 Code. styal’s service will stop. Move remote and WSL homes separately first. You’ll lose access here until Undo.`,
        setup
          ? ["What changes", "Quit", "Open preview"]
          : ["What changes", "Later", customHome ? "View instructions" : "Move now"],
      );
      if (answer === "Later") return start();
      if (answer === "What changes") {
        yield* show("What changes", changes, ["Back"]);
        continue;
      }
      if (setup) return answer === "Open preview" ? start() : false;
      if (customHome) {
        const choice = yield* show(
          "Check your T3 Code home",
          `T3CODE_HOME is set. Quit both apps. Use the styal CLI’s move-to-t3 subcommand in a separate terminal. Pass each path as one argument.\n\n--base-dir for the styal home\n${display(home.baseDir)}\n\n--t3-home for the T3 Code home\n${display(customHome)}`,
          ["Open styal", "Quit"],
        );
        return choice === "Quit" ? false : start();
      }
      if (existing) {
        const scan = yield* Effect.promise((signal) =>
          readMissing(home, signal).catch((cause: unknown) =>
            cause === comparisonTimeout ? { reason: comparisonTimeout.message } : null,
          ),
        ).pipe(
          Effect.raceFirst(
            show(
              "Checking T3 conversations…",
              "Comparing local histories. Nothing will change until you confirm.",
              ["Cancel"],
            ).pipe(Effect.as("cancel" as const)),
          ),
        );
        if (scan === "cancel") return start();
        if (!scan || "reason" in scan) {
          if (
            (yield* show(
              "Couldn’t compare conversations",
              `${scan?.reason ?? "The comparison stopped unexpectedly."}\n\nCancel to try again later. If you skip, all existing T3 conversations stay in the folder set aside.`,
              ["Cancel", "Skip"],
            )) !== "Skip"
          )
            return start();
        } else if (scan.threads) {
          const choice = yield* show(
            "Include missing T3 conversations?",
            `${scan.threads} conversation${scan.threads === 1 ? "" : "s"} across ${scan.projects} project${scan.projects === 1 ? "" : "s"} can be added to the ${preview ? "preview’s" : "styal"} copy, including archives and attachments. T3 settings and scripts stay behind. Unsupported history such as forks can stop the move.\n\nFor matching IDs, styal’s version wins. T3-only messages in those conversations stay in the folder set aside.`,
            ["Cancel", "Include conversations", "Skip"],
          );
          if (choice !== "Skip" && choice !== "Include conversations") return start();
          if (choice === "Include conversations") historyToken = scan.token;
        }

        if (
          (yield* show(
            "Set existing T3 Code data aside?",
            `T3 Code has ${existing} in ${display(NodePath.join(dest, "userdata"))}. After the move it will show ${preview ? "the preview’s" : "styal’s"} threads and settings instead.\n\n${historyToken ? "We’ll add the missing conversations to the copy and keep the original T3 folder separately." : "We’ll keep that folder separately without merging it."} Cancel opens styal without moving anything.\n\n${undoScope}`,
            ["Cancel and open styal", "Set aside and move"],
          )) !== "Set aside and move"
        )
          return start();
        consent = true;
      }
    }
    const preventClose = (event: Electron.Event) => event.preventDefault();
    desktop.startup = "moving";
    win.on("close", preventClose);
    let quitAfterMove = false;
    const { error, undoLines } = yield* Effect.promise(async () => {
      await render(
        undo ? "Restoring app data folders" : "Preparing the move",
        "Keep styal open. This can take several minutes.",
        [],
      );
      log(undo ? "Restoring app data folders." : "Preparing the move.");
      return runMover(home, undo, consent, historyToken, log, (index) => {
        if (index === -1) {
          void render(
            "Downloading the T3 Code engine",
            "styal uses it once to verify your copy. Keep this window open.",
            [],
          );
          return;
        }
        void render(
          "Moving to T3 Code",
          `Step ${index + 1} of 5 · Keep styal open. This can take several minutes.`,
          [],
          index + 1,
        );
      });
    }).pipe(
      Effect.uninterruptible,
      Effect.ensuring(
        Effect.sync(() => {
          quitAfterMove = desktop.startup === "quitAfterMove";
          desktop.startup = "starting";
          win.off("close", preventClose);
        }),
      ),
    );
    if (quitAfterMove) return false;
    state = moveLaunch(home);
    const canStart = state.kind !== "moved" && state.kind !== "recover";
    if (error) {
      yield* promptWithStats(
        undo ? "Couldn’t undo the move" : "Couldn’t move yet",
        display(error),
        [canStart ? "Open styal" : "Back"],
      );
      if (canStart) return start();
    } else if (canStart) {
      yield* show(
        "styal is ready again",
        undo
          ? undoLines.map(display).join("\n")
          : "The previous app data folders are back in place. Retry from Help.",
        ["Open styal"],
      );
      return start();
    }
  }
});
