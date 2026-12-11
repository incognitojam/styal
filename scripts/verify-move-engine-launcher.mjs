import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";

/**
 * Runs the server's hidden move launcher with a stand-in engine: it must report the engine's own
 * id, say the stop message arrived, and exit with the engine's code once the engine has exited.
 */
export async function verifyMoveEngineLauncher(executable, entry) {
  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    if (/^(NODE_|ELECTRON_|T3CODE_|STYAL_)/.test(name)) delete env[name];
  }
  const launcher = NodeChildProcess.spawn(
    executable,
    [...(entry ? [entry] : []), "__move-engine-launcher"],
    { env, stdio: ["ignore", "inherit", "inherit", "ipc"], windowsHide: true },
  );
  const reports = [];
  const deadline = setTimeout(() => {
    launcher.kill();
    throw new Error(`The launcher did not finish: ${JSON.stringify(reports)}`);
  }, 30_000);
  launcher.on("message", (message) => {
    reports.push(message.moveToT3Launcher);
    if (message.moveToT3Launcher?.started !== undefined) launcher.send({ type: "stop" });
  });
  launcher.send({
    command: process.execPath,
    args: ["-e", "process.on('message', () => setImmediate(() => process.exit(23)))"],
  });
  const code = await new Promise((resolve) => launcher.once("exit", resolve));
  clearTimeout(deadline);
  const report = (key) => reports.find((entry) => entry && key in entry);
  NodeAssert.equal(typeof report("started")?.started, "number");
  NodeAssert.notEqual(report("started").started, launcher.pid);
  NodeAssert.deepEqual(report("delivered"), { delivered: true });
  NodeAssert.deepEqual(report("exited"), { exited: { code: 23, signal: null } });
  NodeAssert.equal(code, 23);
  console.log("Packaged move launcher started its engine, passed on the stop, and exited with it");
}

if (import.meta.main) {
  const [, , executable, entry] = process.argv;
  if (!executable)
    throw new Error("Usage: verify-move-engine-launcher.mjs <executable> [server-entry]");
  await verifyMoveEngineLauncher(NodePath.resolve(executable), entry && NodePath.resolve(entry));
}
