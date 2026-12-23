/**
 * The real Teleport controller and its remote endpoint, with `ssh` and `herdr` replaced by local
 * programs. The "other machine" is a second agent folder, and the test plays each arriving Pi.
 */
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { readState } from "../src/core.ts";
import { requestController, runtimeFingerprint, type RemoteMove } from "../src/remote.ts";

const source = join(dirname(import.meta.filename), "..");
const bridge = join(source, "src/bridge.ts");
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

const SSH = `#!/usr/bin/env node
const args = process.argv.slice(2);
const forward = args.indexOf("-R");
if (forward >= 0) {
  const [listen, target] = args[forward + 1].split(":");
  require("node:fs").symlinkSync(target, listen);
  process.stderr.write("debug1: remote forward success for: listen\\n");
  setInterval(() => {}, 1000);
} else process.exitCode = require("node:child_process").spawnSync("sh", ["-c", args.at(-1)], { stdio: "inherit" }).status ?? 1;
`;
const HERDR = `#!/usr/bin/env node
const args = process.argv.slice(2).join(" ");
const pane = { pane_id: "w1:p1", workspace_id: "w1", tab_id: "w1:t1" };
const reply = (result) => process.stdout.write(JSON.stringify({ result }));
if (args.includes("workspace create")) reply({ workspace: { workspace_id: "w1" }, tab: { tab_id: "w1:t1", workspace_id: "w1" }, root_pane: pane });
else if (args.includes("process-info")) reply({ process_info: { foreground_processes: [JSON.parse(require("node:fs").readFileSync(process.env.FIXTURE_PROCESS, "utf8"))] } });
else if (!args.includes("pane run")) reply({ type: "ok" });
`;

async function until<T>(value: () => T | undefined, label: string): Promise<T> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const found = value();
    if (found !== undefined) return found;
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
const archiveOf = (session: string) => session.replace(/\.jsonl$/, ".archive.jsonl");

function move(prepareArchive: (archive: string) => void) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "teleport-remote-archive-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const [bin, here, there, localAgent, remoteAgent] = ["bin", "here", "there", "local-agent", "remote-agent"].map((name) => { const path = join(root, name); mkdirSync(path); return path; });
  for (const [name, content] of [["ssh", SSH], ["herdr", HERDR]]) { writeFileSync(join(bin, name), content); chmodSync(join(bin, name), 0o700); }
  const sessionId = "archive-session";
  const stateDir = join(localAgent, "teleport", sessionId);
  const bridgeDir = join(stateDir, "bridges", "1a");
  mkdirSync(bridgeDir, { recursive: true });
  const sourceSession = join(root, "source.jsonl");
  const sessionText = `${JSON.stringify({ type: "session", version: 3, id: sessionId, cwd: here })}\n`;
  writeFileSync(sourceSession, sessionText);
  prepareArchive(archiveOf(sourceSession));
  const request: RemoteMove = {
    id: "1a", host: "other", path: there, machine: "other", remoteSession: "test", sessionId, sessionText, state: { version: 1, history: [], resources: {} },
    execution: { sessionId, toolCallId: "move", parentToolCallId: "move" }, sourceCwd: here, sourceSession, sourcePid: 2 ** 30, stateDir,
    herdr: { session: "test", workspaceId: "w0", tabId: "w0:t1", paneId: "w0:p1" }, fingerprint: runtimeFingerprint(), remoteWorker: bridge, remoteAgentDir: remoteAgent,
    localVersion: "1", remoteVersion: "1", sourceBashHidden: false, expectedModel: { provider: "test", id: "model", thinkingLevel: "off" },
  };
  writeFileSync(join(bridgeDir, "request.json"), JSON.stringify(request));
  const processFile = join(root, "process.json");
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${bin}:${process.env.PATH}`, FIXTURE_PROCESS: processFile };
  for (const key of Object.keys(env)) if (key.startsWith("HC_") || key.startsWith("HERDR_") || key.startsWith("PI_TELEPORT_")) delete env[key];
  const controller = spawn(process.execPath, ["--experimental-strip-types", bridge, "controller", join(bridgeDir, "request.json")], { cwd: here, env, stdio: "inherit" });
  cleanups.push(() => { controller.kill(); });
  const json = (path: string) => existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined;
  const arrivals = (agent: string) => { const path = join(agent, "teleport", sessionId, "arrivals"); return existsSync(path) ? readdirSync(path).map((id) => join(path, id)) : []; };
  /** Report readiness as the Pi that Herdr would have started for the newest arrival. */
  async function arrive(agent: string) {
    const handoff = await until(() => arrivals(agent).map((dir) => json(join(dir, "handoff.json"))).find(Boolean), "an arrival");
    writeFileSync(processFile, JSON.stringify({ pid: process.pid, cwd: handoff.cwd }));
    const { socket, token, ...ready } = handoff;
    await requestController({ socket, token }, { ...ready, pid: process.pid, action: "ready" });
    return handoff as { sessionFile: string; cwd: string };
  }
  return { here, sessionId, sourceSession, sessionText, localAgent, remoteAgent, arrive, arrivals, result: () => until(() => json(join(bridgeDir, "result.json")), "the move result") };
}

test.skipIf(process.platform === "win32")("a move to another machine and back carries the compacted history", async () => {
  // Larger than one transfer chunk.
  const history = `${JSON.stringify({ type: "custom", id: "old", data: "h".repeat(1024) })}\n`.repeat(20_000);
  const fixture = move((archive) => writeFileSync(archive, history));
  const there = await fixture.arrive(fixture.remoteAgent);
  expect(await fixture.result()).toMatchObject({ ok: true });
  expect(readFileSync(archiveOf(there.sessionFile), "utf8") === history).toBe(true);

  const grown = `${history}${JSON.stringify({ type: "custom", id: "compacted-there" })}\n`;
  writeFileSync(archiveOf(there.sessionFile), grown);
  const state = readState(join(fixture.remoteAgent, "teleport", fixture.sessionId));
  const returning = requestController(state.returnRoute!, {
    action: "return", operationId: state.returnRoute!.operationId, sessionText: readFileSync(there.sessionFile, "utf8"), sessionFile: there.sessionFile, state,
    execution: { sessionId: fixture.sessionId, toolCallId: "back", parentToolCallId: "back" }, cwd: there.cwd, sourcePid: 2 ** 30, sourcePlatform: process.platform,
    expectedModel: { provider: "test", id: "model", thinkingLevel: "off" },
  });
  const home = await fixture.arrive(fixture.localAgent);
  await returning;
  expect(readFileSync(archiveOf(home.sessionFile), "utf8") === grown).toBe(true);
  expect(readFileSync(archiveOf(fixture.sourceSession), "utf8") === history).toBe(true);
}, 90_000);

test.skipIf(process.platform === "win32")("a move whose history cannot be sent is closed at the other machine and keeps the source", async () => {
  const fixture = move((archive) => mkdirSync(archive));
  await fixture.arrive(fixture.remoteAgent);
  expect(await fixture.result()).toMatchObject({ ok: false, uncertain: false });
  expect(fixture.arrivals(fixture.remoteAgent)).toEqual([]);
  expect(readFileSync(fixture.sourceSession, "utf8")).toBe(fixture.sessionText);
}, 90_000);
