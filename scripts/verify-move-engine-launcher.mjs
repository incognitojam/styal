/* oxlint-disable t3code/no-global-process-runtime -- Standalone packaging check runs outside Effect. */
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";

/**
 * Runs the server's hidden move launcher with a stand-in engine: it must report the engine's own
 * id, pass on the stop message, and report the engine's exit code. On its own it then exits with
 * that code; leading a process group, as on macOS and Linux, it ends the group when told to.
 */
export async function verifyMoveEngineLauncher(executable, entry) {
  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    if (/^(NODE_|ELECTRON_|T3CODE_|STYAL_|T3_)/.test(name)) delete env[name];
  }
  const launcherArgs = [...(entry ? [entry] : []), "__move-engine-launcher"];
  for (const group of process.platform === "win32" ? [false] : [false, true]) {
    const launcher = NodeChildProcess.spawn(executable, launcherArgs, {
      env,
      stdio: ["ignore", "inherit", "inherit", "ipc"],
      detached: group,
      windowsHide: true,
    });
    const reports = [];
    const deadline = setTimeout(() => {
      launcher.kill();
      throw new Error(`The launcher did not finish: ${JSON.stringify(reports)}`);
    }, 30_000);
    launcher.on("message", (message) => {
      const report = message.moveToT3Launcher;
      reports.push(report);
      if (report?.started !== undefined) launcher.send({ type: "stop" });
      if (group && report?.exited !== undefined) launcher.send({ moveToT3Launcher: "end" });
    });
    launcher.send({
      command: process.execPath,
      args: ["-e", "process.on('message', () => setImmediate(() => process.exit(23)))"],
      ...(group ? { watch: launcherArgs } : {}),
    });
    const [code, signal] = await new Promise((resolve) =>
      launcher.once("exit", (...exit) => resolve(exit)),
    );
    clearTimeout(deadline);
    const report = (key) => reports.find((entry) => entry && key in entry);
    NodeAssert.equal(typeof report("started")?.started, "number");
    NodeAssert.notEqual(report("started").started, launcher.pid);
    NodeAssert.deepEqual(report("exited"), { exited: { code: 23, signal: null } });
    if (group) NodeAssert.equal(signal, "SIGKILL");
    else NodeAssert.equal(code, 23);
  }
  console.log("Move launcher started its engine, passed on the stop, and reported its exit");
}

if (import.meta.main) {
  const [, , executable, entry] = process.argv;
  if (!executable)
    throw new Error("Usage: verify-move-engine-launcher.mjs <executable> [server-entry]");
  await verifyMoveEngineLauncher(NodePath.resolve(executable), entry && NodePath.resolve(entry));
}
