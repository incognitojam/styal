// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { expect } from "vite-plus/test";

// A stand-in mover: starts a long-running stand-in engine that shares the test's output pipe,
// arms the guard over it, and reports. The pipe closes only once both have exited.
const parentScript = (guardModule: string) => `
import * as ChildProcess from "node:child_process";
import { armParentGuard } from ${JSON.stringify(guardModule)};
const engine = ChildProcess.spawn(process.execPath, ["-e", "setInterval(() => {}, 1 << 30)"], {
  stdio: ["ignore", "inherit", "ignore"],
  detached: process.platform !== "win32",
});
engine.on("spawn", () => {
  armParentGuard({ enginePid: engine.pid, platform: process.platform, systemRoot: process.env.SystemRoot });
  process.stdout.write("armed\\n");
});
setInterval(() => {}, 1 << 30);
`;

describe("armParentGuard", () => {
  it.live("stops the engine when the process that started it is killed outright", () =>
    Effect.promise(async () => {
      const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "parent-guard-"));
      try {
        const script = NodePath.join(dir, "parent.mjs");
        const guardModule = NodeURL.pathToFileURL(
          NodePath.join(import.meta.dirname, "parentGuard.ts"),
        ).href;
        NodeFS.writeFileSync(script, parentScript(guardModule));
        const parent = NodeChildProcess.spawn(process.execPath, [script], {
          stdio: ["ignore", "pipe", "inherit"],
        });
        const closed = new Promise<void>((resolve) => parent.stdout.on("end", resolve));
        let output = "";
        await new Promise<void>((resolve) =>
          parent.stdout.on("data", (chunk) => {
            output += String(chunk);
            if (output.includes("armed")) resolve();
          }),
        );
        parent.kill("SIGKILL");
        // Ends only when the stand-in engine, which also holds the pipe, has exited.
        await closed;
        expect(output).toBe("armed\n");
      } finally {
        NodeFS.rmSync(dir, { recursive: true, force: true });
      }
    }),
  );
});
