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
import { DesktopState } from "./DesktopState.ts";
import { DesktopShutdown } from "./DesktopShutdown.ts";
import type { DesktopEnvironment } from "./DesktopEnvironment.ts";

type Home = Pick<
  DesktopEnvironment["Service"],
  "baseDir" | "stateDir" | "homeDirectory" | "backendEntryPath" | "installVariant"
>;

export function moveMode(
  flag: string | undefined,
  home: Pick<Home, "baseDir" | "stateDir" | "installVariant">,
  settings: { localEnvironmentEnabled: boolean; wslOnly: boolean; wslBackendEnabled: boolean },
  previewBuild = false,
) {
  if (flag !== "1" && !(flag === undefined && previewBuild && home.installVariant === "preview"))
    return "off";
  if (!settings.localEnvironmentEnabled || (settings.wslOnly && settings.wslBackendEnabled))
    return "other";
  return NodePath.isAbsolute(home.baseDir) &&
    home.stateDir === NodePath.join(home.baseDir, "userdata")
    ? "local"
    : "off";
}

export function moveLaunch(
  home: Pick<Home, "baseDir" | "stateDir" | "installVariant">,
  mode: "local" | "other" = "local",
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

function moverArgs(home: Home) {
  return [home.backendEntryPath, "move-to-t3", "--base-dir", home.baseDir];
}
const moverOptions = () => ({
  env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
  windowsHide: true,
});

async function checkMove(home: Home) {
  const { stdout } = await NodeUtil.promisify(NodeChildProcess.execFile)(
    process.execPath,
    [...moverArgs(home), "--desktop-check"],
    moverOptions(),
  );
  const check: { readiness: "upgrade" | "ready" | "empty" | "unavailable"; existing?: string } =
    JSON.parse(stdout);
  return check;
}

async function runMover(
  home: Home,
  undo: boolean,
  consent: boolean,
  progress: (step: number) => void,
) {
  const undoLines: string[] = [];
  const error = await new Promise<string>((resolve) => {
    const child = NodeChildProcess.spawn(
      process.execPath,
      [
        ...moverArgs(home),
        "--desktop-move",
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
      if (undo) undoLines.push(line);
      if (line.startsWith("Downloading the T3 Code")) progress(-1);
      if (line.startsWith("Staging in ")) progress(0);
      if (line.startsWith("Snapshot taken")) progress(1);
      if (line.startsWith("Converted:")) progress(2);
      if (line.startsWith("Carried attachments")) progress(3);
      if (line.startsWith("Checking the upgraded copy")) progress(4);
    });
    child.once("error", (cause) => resolve(cause.message));
    child.once("close", (code) =>
      resolve(
        code === 0
          ? ""
          : stderr.trim() && !/^\s+at /m.test(stderr)
            ? stderr.trim()
            : "The mover stopped unexpectedly. Keep both data folders and restart styal to check the move.",
      ),
    );
  });
  return { error, undoLines };
}

export const offerMove = Effect.fn("desktop.offerMove")(function* (
  home: Home,
  mode: "local" | "other",
) {
  let state: MoveState = moveLaunch(home, mode);
  let existing: string | undefined;
  if (state.kind === "offer") {
    const check = yield* Effect.promise(() => checkMove(home).catch(() => null));
    if (check?.readiness === "upgrade") state = { kind: "upgrade" };
    else if (check?.readiness === "empty" && home.installVariant === "preview")
      state = { kind: "setup" };
    else if (check?.readiness === "ready" || check?.readiness === "empty")
      existing = check.existing;
    else state = { kind: "unavailable" };
  }
  if (state.kind === "start") return true;
  const windows = yield* ElectronWindow;
  const win = yield* windows.create(
    {
      width: 600,
      height: 448,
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
  return yield* presentMove(home, win, state, existing).pipe(
    Effect.raceFirst(shutdown.awaitRequest.pipe(Effect.as(false))),
  );
});

type MoveState = ReturnType<typeof moveLaunch> | { kind: "unavailable" };

const presentMove = Effect.fn("desktop.presentMove")(function* (
  home: Home,
  win: Electron.BrowserWindow,
  state: MoveState,
  existing: string | undefined,
) {
  const display = (path: string) =>
    path.startsWith(NodePath.join(home.homeDirectory, "/"))
      ? "~" + path.slice(home.homeDirectory.length)
      : path;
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
  header{font-weight:650;color:light-dark(#636363,#aaa)}
  h1{font-size:23px;letter-spacing:-.6px;line-height:1.25;margin:10px 0 12px}
  main{overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;color:light-dark(#444,#ccc)}
  footer{display:flex;gap:10px;justify-content:end;margin-top:auto;padding-top:16px}
  button{font:500 14px system-ui;border:1px solid #8886;border-radius:8px;background:transparent;padding:9px 16px;cursor:pointer}
  button:hover{background:#8882}button:last-child{background:CanvasText;color:Canvas}button:last-child:hover{opacity:.85}
  ol{list-style:none;padding:0;margin:20px 0 0;line-height:1.7;color:light-dark(#666,#aaa)}li.active{font-weight:650;color:CanvasText}
  progress{width:100%;margin-top:20px;accent-color:CanvasText}
  @media(max-height:400px){body{padding:14px 18px}main{line-height:1.35}button{padding:9px 12px}}
  </style><header>styal → T3 Code</header><h1></h1><main></main><progress hidden max="5"></progress><ol hidden></ol><footer></footer>`;
  yield* Effect.promise(() =>
    win.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(html)),
  );
  win.show();
  const render = (
    title: string,
    detail: string,
    buttons: string[],
    step?: number,
  ): Promise<string> =>
    win.webContents.executeJavaScript(`((title,detail,buttons,step)=>{
      document.querySelector("h1").textContent=title;
      const main=document.querySelector("main");
      main.textContent=detail;
      main.scrollTop=0;
      const bar=document.querySelector("progress");
      bar.hidden=!step;
      bar.value=step||0;
      const list=document.querySelector("ol");
      list.hidden=!step;
      list.replaceChildren();
      if(step) ${JSON.stringify(steps)}.forEach((name,i)=>{
        const row=document.createElement("li");
        row.textContent=(i+1<step?"✓ ":i+1+". ")+name;
        if(i+1===step)row.className="active";
        list.append(row);
      });
      const footer=document.querySelector("footer");
      footer.replaceChildren();
      if(!buttons.length)return "";
      return new Promise(resolve=>buttons.forEach(label=>{
        const button=document.createElement("button");
        button.textContent=label;
        button.onclick=()=>resolve(label);
        footer.append(button);
      }));
    })(...${JSON.stringify([title, detail, buttons, step])})`);
  const show = (title: string, detail: string, buttons: string[]) =>
    Effect.promise(() => render(title, detail, buttons));
  const start = () => {
    // Closing the only window quits Electron on Linux and Windows.
    win.off("closed", quit);
    win.hide();
    Electron.app.once("browser-window-created", () => win.destroy());
    return true;
  };
  const customHome = (yield* HostProcess.Environment).T3CODE_HOME?.trim();
  const dest = NodePath.join(home.homeDirectory, ".t3");
  if (state.kind === "other") {
    yield* show(
      "Move on the computer that holds your data",
      "This app uses a remote or WSL environment. Quit styal before moving. In each remote computer or WSL distribution, use its updated styal app or the move-to-t3 subcommand in a separate terminal. Set --base-dir and --t3-home to that environment’s styal and T3 Code homes. Pair it again in T3 Code.",
      ["Open styal"],
    );
    return start();
  }
  const preview = home.installVariant === "preview";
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
    if (state.kind === "moved") {
      const launch =
        state.destination === dest
          ? "Open T3 Code."
          : `Open T3 Code with T3CODE_HOME set to ${display(state.destination)}.`;
      const answer = yield* show(
        "Your data is now in T3 Code",
        `${launch} Pair devices, reconnect other computers and review paused tasks and automation.\n\nUndo restores only the previous app data folders.`,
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
      const answer = yield* show(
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
        if (
          (yield* show(
            "Set existing T3 Code data aside?",
            `T3 Code has ${existing} in ${display(NodePath.join(dest, "userdata"))}. After the move it will show ${preview ? "the preview’s" : "styal’s"} threads and settings instead.\n\nWe’ll keep that folder separately without merging it. Cancel opens styal without moving anything.\n\n${undoScope}`,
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
      return runMover(home, undo, consent, (index) => {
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
      yield* show(undo ? "Couldn’t undo the move" : "Couldn’t move yet", error, [
        canStart ? "Open styal" : "Back",
      ]);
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
