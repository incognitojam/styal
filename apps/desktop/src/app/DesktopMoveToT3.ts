// @effect-diagnostics nodeBuiltinImport:off - Electron runs the bundled CLI as Node and streams its progress.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Electron from "electron";

import { ElectronWindow } from "../electron/ElectronWindow.ts";
import { DesktopShutdown } from "./DesktopShutdown.ts";
import type { DesktopEnvironment } from "./DesktopEnvironment.ts";

type Home = Pick<
  DesktopEnvironment["Service"],
  "baseDir" | "stateDir" | "homeDirectory" | "backendEntryPath"
>;

export function moveEnabled(
  flag: string | undefined,
  home: Pick<Home, "baseDir" | "stateDir">,
  settings: { localEnvironmentEnabled: boolean; wslOnly: boolean; wslBackendEnabled: boolean },
) {
  return (
    flag === "1" &&
    settings.localEnvironmentEnabled &&
    !(settings.wslOnly && settings.wslBackendEnabled) &&
    NodePath.isAbsolute(home.baseDir) &&
    home.stateDir === NodePath.join(home.baseDir, "userdata")
  );
}

export function moveLaunch(home: Pick<Home, "baseDir" | "stateDir">) {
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
  if (!NodeFS.existsSync(NodePath.join(home.stateDir, "statev2.sqlite")))
    return { kind: "start" } as const;
  return { kind: "offer" } as const;
}

export const moveMenuLabel = "Restart to move to T3 Code…";

const changes = `Projects, threads (including archives), attachments and provider settings carry over. Worktrees stay where they are. Grok threads are read-only.

Pair devices and link computers again. Re-enable scheduled tasks and automation, restart watches and recreate shortcuts. Set up external secrets again. styal Link and coordinator instructions don’t transfer.`;

const steps = [
  "Copying your data",
  "Converting projects and threads",
  "Checking the copy",
  "Starting T3 Code once to verify the copy",
  "Finishing checks and switching to T3 Code",
];

function runMover(home: Home, undo: boolean, consent: boolean, progress: (step: number) => void) {
  return new Promise<string>((resolve) => {
    const child = NodeChildProcess.spawn(
      process.execPath,
      [
        home.backendEntryPath,
        "move-to-t3",
        "--base-dir",
        home.baseDir,
        ...(undo ? ["--undo"] : consent ? ["--set-aside-t3-data"] : []),
      ],
      {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let error = "";
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      error += chunk;
    });
    NodeReadline.createInterface({ input: child.stdout }).on("line", (line) => {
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
          : error.trim() || "The mover stopped unexpectedly. Restart styal to recover.",
      ),
    );
  });
}

export const offerMove = Effect.fn("desktop.offerMove")(function* (home: Home) {
  const state = moveLaunch(home);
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
  return yield* presentMove(home, win, state).pipe(
    Effect.raceFirst(shutdown.awaitRequest.pipe(Effect.as(false))),
  );
});

const presentMove = Effect.fn("desktop.presentMove")(function* (
  home: Home,
  win: Electron.BrowserWindow,
  state: ReturnType<typeof moveLaunch>,
) {
  const display = (path: string) =>
    path.startsWith(NodePath.join(home.homeDirectory, "/"))
      ? "~" + path.slice(home.homeDirectory.length)
      : path;
  const quit = () => Electron.app.quit();
  win.once("closed", quit);
  win.setMenu(null);
  const html = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
  <style>
  :root{color-scheme:light dark;font:15px/1.5 system-ui}
  body{margin:0;padding:30px 34px;box-sizing:border-box;height:100vh;display:flex;flex-direction:column}
  header{font-weight:650;color:light-dark(#636363,#aaa)}
  h1{font-size:23px;letter-spacing:-.6px;line-height:1.25;margin:18px 0 12px}
  main{overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;color:light-dark(#444,#ccc)}
  footer{display:flex;gap:10px;justify-content:end;margin-top:auto;padding-top:22px}
  button{font:500 14px system-ui;border:1px solid #8886;border-radius:8px;background:transparent;padding:9px 16px;cursor:pointer}
  button:hover{background:#8882}button:last-child{background:CanvasText;color:Canvas}button:last-child:hover{opacity:.85}
  ol{list-style:none;padding:0;margin:20px 0 0;line-height:1.7;color:light-dark(#666,#aaa)}li.active{font-weight:650;color:CanvasText}
  progress{width:100%;margin-top:20px;accent-color:CanvasText}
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
  for (;;) {
    let undo = false;
    let consent = false;
    if (state.kind === "moved") {
      const answer = yield* show(
        "Your data is now in T3 Code",
        `Open T3 Code with ${display(state.destination)}. Pair devices, reconnect other computers and review paused tasks and automation.\n\nstyal keeps its original copy for Undo.`,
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
          "Quit T3 Code first. Undo restores the previous homes. New work in T3 Code stays in a separate folder and won’t appear in styal.",
          ["Cancel", "Undo"],
        )) !== "Undo"
      )
        continue;
      undo = true;
    } else if (state.kind === "recover") {
      if (
        (yield* show(
          "The move needs attention",
          "Quit T3 Code, then undo the interrupted move before opening styal.",
          ["Quit", "Undo"],
        )) !== "Undo"
      )
        return false;
      undo = true;
    } else {
      const answer = yield* show(
        "Move to T3 Code",
        `styal is ending. Move your local projects and threads from ${display(home.baseDir)} to ${display(customHome || dest)}. Remote and WSL homes stay separate.\n\nSave drafts and finish active work first. Quit T3 Code. The move stops styal’s background service and keeps your original data for Undo.`,
        ["What changes", "Later", "Move now"],
      );
      if (answer === "Later") return start();
      if (answer === "What changes") {
        yield* show("What changes", changes, ["Back"]);
        continue;
      }
      if (customHome) {
        yield* show(
          "Check your T3 Code home",
          `T3CODE_HOME is set. Quit both apps and run styal move-to-t3 in a separate terminal with these options.\n\n--base-dir for the styal home (${display(home.baseDir)})\n--t3-home for the T3 Code home (${display(customHome)})`,
          ["Open styal"],
        );
        return start();
      }
      if (NodeFS.existsSync(NodePath.join(dest, "userdata"))) {
        if (
          (yield* show(
            "Set existing T3 Code data aside?",
            `The folder ${display(NodePath.join(dest, "userdata"))} will be kept separately. Undo restores it. To combine histories, choose Cancel and use Settings → Import data in styal first.`,
            ["Cancel", "Set aside and move"],
          )) !== "Set aside and move"
        )
          continue;
        consent = true;
      }
    }
    const preventClose = (event: Electron.Event) => event.preventDefault();
    yield* show(
      undo ? "Restoring your previous data" : "Preparing the move",
      "Keep styal open. This can take several minutes.",
      [],
    );
    win.on("close", preventClose);
    // Shutdown can dismiss a prompt, but it must wait for the CLI to release both homes.
    const error = yield* Effect.promise(() =>
      runMover(home, undo, consent, (index) => {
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
      }),
    ).pipe(
      Effect.uninterruptible,
      Effect.ensuring(
        Effect.sync(() => {
          win.off("close", preventClose);
        }),
      ),
    );
    state = moveLaunch(home);
    if (error) {
      const canStart = state.kind === "offer" || state.kind === "start";
      yield* show(
        undo ? "Couldn’t undo the move" : "Couldn’t move yet",
        error +
          (canStart
            ? "\n\nLet styal finish startup and any history import. Retry from Help → " +
              moveMenuLabel
            : ""),
        [canStart ? "Open styal" : "Back"],
      );
      if (canStart) return start();
    } else if (state.kind !== "moved") {
      yield* show(
        "styal is ready again",
        undo
          ? "Your previous data is restored."
          : "The interrupted move was rolled back. Retry from Help.",
        ["Open styal"],
      );
      return start();
    }
  }
});
