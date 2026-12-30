import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, test } from "vitest";
import { shellQuote } from "../src/remote.ts";

const cli = resolve("node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");
const extension = resolve("src/index.ts");
const provider = resolve("test/fixtures/broker-provider.ts");
const children: ChildProcessWithoutNullStreams[] = [];
let root = "";
let server: Server | undefined;

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await new Promise<void>((done) => child.once("exit", () => done()));
    }
  }
  if (server) await new Promise<void>((done) => server!.close(() => done()));
  server = undefined;
  if (root) rmSync(root, { recursive: true, force: true });
});

async function until<T>(read: () => T | undefined, what: string): Promise<T> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const value = read();
    if (value !== undefined) return value;
    await new Promise((done) => setTimeout(done, 25));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

function fixture() {
  root = mkdtempSync(join(tmpdir(), "teleport-broker-rpc-"));
  const source = join(root, "source"), target = join(root, "target"), agent = join(root, "agent"), bin = join(root, "bin");
  for (const path of [source, target, agent, bin]) mkdirSync(path);
  writeFileSync(join(agent, "settings.json"), JSON.stringify({ extensions: [extension, provider], defaultProvider: "broker-test", defaultModel: "model", quietStartup: true }));
  writeFileSync(join(bin, "pi"), `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(cli)} "$@"\n`, { mode: 0o700 });
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${bin}:${process.env.PATH}`, PI_CODING_AGENT_DIR: agent, BROKER_TEST_TARGET: target, PI_HERDR_RPC_OWNER: String(process.pid) };
  for (const key of ["PI_HERDR_TELEPORT_RECORD", "PI_HERDR_TELEPORT_SOCKET", "PI_HERDR_TELEPORT_TOKEN", "PI_TELEPORT_HANDOFF", "PI_TELEPORT_CONTINUATION", "HC_TERMINAL_ID", "HC_TERMINAL_SOCKET", "HERDR_ENV", "HERDR_SOCKET_PATH", "HERDR_SESSION", "HERDR_WORKSPACE_ID", "HERDR_TAB_ID", "HERDR_PANE_ID"]) delete env[key];
  return { source, target, env };
}

const archiveOf = (session: string) => session.replace(/\.jsonl$/, ".archive.jsonl");
const history = '{"type":"custom","id":"compacted"}\n';

function launch(cwd: string, env: NodeJS.ProcessEnv, session?: string) {
  const child = spawn(process.execPath, [cli, "--mode", "rpc", ...(session ? ["--session", session] : [])], { cwd, env, stdio: "pipe" });
  children.push(child);
  let output = "", errors = "";
  child.stdout.on("data", (data) => { output += data; });
  child.stderr.on("data", (data) => { errors += data; });
  return { child, output: () => output, errors: () => errors, send: (command: object) => child.stdin.write(`${JSON.stringify(command)}\n`) };
}

// The stub deliberately acts as the direct RPC parent, and persists the outcome
// before replying just as the real owner must. No user's Herdr server is touched.
test.each(["committed", "failed"] as const)("RPC broker %s arrival is durable and replayed once", async (outcome) => {
  const { source, target, env } = fixture();
  const socket = join(root, "broker.sock");
  let recordPath: string | undefined;
  const arrivals: any[] = [];
  server = createServer((connection) => {
    let input = "";
    connection.on("data", (chunk) => {
      input += chunk.toString();
      if (!input.includes("\n")) return;
      const request = JSON.parse(input.split("\n")[0]);
      expect(request.token).toBe("test-token");
      if (request.op === "restart") {
        recordPath = request.record;
        connection.end(`${JSON.stringify({ accepted: true })}\n`);
      } else {
        arrivals.push(request);
        const record = JSON.parse(readFileSync(request.record, "utf8"));
        writeFileSync(request.record, JSON.stringify({ ...record, state: outcome, ...(outcome === "failed" ? { error: "destination refused" } : {}) }));
        connection.end(`${JSON.stringify(outcome === "committed" ? { committed: true } : { committed: false, error: "destination refused" })}\n`);
      }
    });
  });
  await new Promise<void>((done) => server!.listen(socket, done));
  const brokerEnv = { ...env, PI_HERDR_TELEPORT_SOCKET: socket, PI_HERDR_TELEPORT_TOKEN: "test-token" };
  const first = launch(source, brokerEnv);
  first.send({ type: "prompt", message: "Move to the target." });
  const path = await until(() => recordPath, `restart; stderr=${first.errors()}`);
  const record = JSON.parse(readFileSync(path, "utf8"));
  expect(record).toMatchObject({ state: "prepared", source: { cwd: source }, target: { cwd: target } });
  expect(existsSync(record.source.session)).toBe(true);
  expect(existsSync(record.target.session)).toBe(true);
  first.child.kill("SIGKILL");
  await new Promise<void>((done) => first.child.once("exit", () => done()));
  const endpoint = outcome === "committed" ? record.target : record.source;
  const arrivalEnv = { ...brokerEnv, PI_HERDR_TELEPORT_RECORD: path, BROKER_TEST_RESUMED: "1" };
  const resumed = launch(endpoint.cwd, arrivalEnv, endpoint.session);
  await until(() => existsSync(endpoint.session) && readFileSync(endpoint.session, "utf8").includes("Broker continuation completed.") ? true : undefined, `continuation; stderr=${resumed.errors()}`);
  expect(arrivals).toHaveLength(1);
  expect(arrivals[0]).toMatchObject({ op: "arrived", id: record.id, record: path });
  if (outcome === "committed") {
    await until(() => !existsSync(record.source.session) ? true : undefined, "source cleanup after durable continuation");
  } else {
    expect(existsSync(record.source.session)).toBe(true);
  }
  resumed.child.kill("SIGKILL");
  await new Promise<void>((done) => resumed.child.once("exit", () => done()));
  const replay = launch(endpoint.cwd, arrivalEnv, endpoint.session);
  await until(() => arrivals.length === 2 ? true : undefined, `replay; stderr=${replay.errors()}`);
  await new Promise((done) => setTimeout(done, 300));
  const entries = readFileSync(endpoint.session, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  expect(entries.filter((entry) => entry.type === "custom_message" && entry.details?.brokerOperationId === record.id)).toHaveLength(1);
  expect(entries.filter((entry) => entry.message?.content?.some?.((part: any) => part.text === "Broker continuation completed."))).toHaveLength(1);
}, 90_000);

test("destination validation abort restores and continues the source", async () => {
  const { source, target, env } = fixture();
  const socket = join(root, "broker.sock");
  let recordPath: string | undefined;
  const requests: any[] = [];
  server = createServer((connection) => {
    let input = "";
    connection.on("data", (chunk) => {
      input += chunk.toString();
      if (!input.includes("\n")) return;
      const request = JSON.parse(input.split("\n")[0]);
      expect(request.token).toBe("test-token");
      requests.push(request);
      if (request.op === "restart") {
        recordPath = request.record;
        connection.end(`${JSON.stringify({ accepted: true })}\n`);
      } else if (request.op === "abort") {
        const record = JSON.parse(readFileSync(request.record, "utf8"));
        writeFileSync(request.record, JSON.stringify({ ...record, state: "failed", error: request.error }));
        connection.end(`${JSON.stringify({ committed: false, error: request.error })}\n`);
      } else {
        const record = JSON.parse(readFileSync(request.record, "utf8"));
        connection.end(`${JSON.stringify({ committed: false, error: record.error })}\n`);
      }
    });
  });
  await new Promise<void>((done) => server!.listen(socket, done));
  const brokerEnv = { ...env, PI_HERDR_TELEPORT_SOCKET: socket, PI_HERDR_TELEPORT_TOKEN: "test-token" };
  const first = launch(source, brokerEnv);
  first.send({ type: "prompt", message: "Move to the target." });
  const path = await until(() => recordPath, `restart; stderr=${first.errors()}`);
  const record = JSON.parse(readFileSync(path, "utf8"));
  first.child.kill("SIGKILL");
  await new Promise<void>((done) => first.child.once("exit", () => done()));

  const destination = launch(target, { ...brokerEnv, PI_HERDR_TELEPORT_RECORD: path, BROKER_TEST_RESUMED: "1", BROKER_TEST_MISSING_MODEL: "1" }, record.target.session);
  const abort = await until(() => requests.find((request) => request.op === "abort"), `destination abort; stderr=${destination.errors()}`);
  expect(abort).toMatchObject({ op: "abort", record: path, id: record.id });
  expect(abort.error).toContain("broker-test/model");
  expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ state: "failed", error: abort.error });
  destination.send({ type: "get_state", id: "destination-ready" });
  await until(() => destination.output().includes('"id":"destination-ready"') ? true : undefined, `destination RPC ready; stderr=${destination.errors()}`);
  destination.child.kill("SIGKILL");
  await new Promise<void>((done) => destination.child.once("exit", () => done()));
  expect(existsSync(record.source.session)).toBe(true);
  const destinationEntries = readFileSync(record.target.session, "utf8");
  expect(destinationEntries).not.toContain("pi-agent-teleport-continuation");
  expect(destinationEntries).not.toContain("Broker continuation completed.");

  const restored = launch(source, { ...brokerEnv, PI_HERDR_TELEPORT_RECORD: path, BROKER_TEST_RESUMED: "1" }, record.source.session);
  await until(() => readFileSync(record.source.session, "utf8").includes("Broker continuation completed.") ? true : undefined, `source continuation; stderr=${restored.errors()}`);
  expect(requests.filter((request) => request.op === "abort")).toHaveLength(1);
  expect(requests.filter((request) => request.op === "arrived")).toEqual([expect.objectContaining({ id: record.id, record: path })]);
  const entries = readFileSync(record.source.session, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  expect(entries.filter((entry) => entry.type === "custom_message" && entry.customType === "pi-agent-teleport-failure" && entry.details?.brokerOperationId === record.id)).toHaveLength(1);
  expect(existsSync(record.source.session)).toBe(true);
}, 90_000);

test.each([
  ["committed", false], ["failed", false], ["committed", true], ["failed", true],
] as const)("same-directory restart reports %s (discard: %s) and delivers its continuation once", async (outcome, discard) => {
  const { source, env } = fixture();
  const settings = join(root, "agent", "settings.json");
  const config = JSON.parse(readFileSync(settings, "utf8"));
  config.extensions.push(resolve("test/fixtures/restart-trigger.ts"));
  writeFileSync(settings, JSON.stringify(config));
  const resultFile = join(root, "result.json");
  writeFileSync(resultFile, "", { mode: 0o600, flag: "wx" });
  const socket = join(root, "broker.sock");
  let recordPath: string | undefined;
  let arrivals = 0;
  server = createServer((connection) => {
    let input = "";
    connection.on("data", (chunk) => {
      input += chunk.toString();
      if (!input.includes("\n")) return;
      const request = JSON.parse(input.split("\n")[0]);
      if (request.op === "restart") {
        recordPath = request.record;
        connection.end(`${JSON.stringify({ accepted: true })}\n`);
      } else {
        arrivals++;
        const record = JSON.parse(readFileSync(request.record, "utf8"));
        writeFileSync(request.record, JSON.stringify({ ...record, state: outcome, ...(outcome === "failed" ? { error: "fixture failure" } : {}) }));
        connection.end(`${JSON.stringify(outcome === "committed" ? { committed: true } : { committed: false, error: "fixture failure" })}\n`);
      }
    });
  });
  await new Promise<void>((done) => server!.listen(socket, done));
  const brokerEnv = { ...env, BROKER_TEST_RESUMED: "1", BROKER_TEST_RESULT: resultFile, BROKER_TEST_DISCARD: discard ? "1" : "0", PI_HERDR_TELEPORT_SOCKET: socket, PI_HERDR_TELEPORT_TOKEN: "test-token" };
  const first = launch(source, brokerEnv);
  first.send({ type: "prompt", message: "Prepare the session." });
  await until(() => first.output().includes('"type":"agent_end"') ? true : undefined, `idle session; stderr=${first.errors()}`);
  const sessions = join(root, "agent", "sessions");
  const original = readdirSync(sessions, { recursive: true }).map(String).find((name) => name.endsWith(".jsonl"))!;
  writeFileSync(archiveOf(join(sessions, original)), history);
  first.send({ type: "prompt", message: "/test-restart" });
  const path = await until(() => recordPath, `restart request; stderr=${first.errors()}`);
  const record = JSON.parse(readFileSync(path, "utf8"));
  expect(record.source.cwd).toBe(source);
  expect(record.target.cwd).toBe(source);
  expect(record.target.session).not.toBe(record.source.session);
  first.child.kill("SIGKILL");
  await new Promise<void>((done) => first.child.once("exit", () => done()));
  const endpoint = outcome === "committed" ? record.target : record.source;
  const calls = join(root, "restart-model-calls");
  const arrivalEnv = { ...brokerEnv, PI_HERDR_TELEPORT_RECORD: path, BROKER_TEST_CALLS: calls };
  const resumed = launch(source, arrivalEnv, endpoint.session);
  await until(() => readFileSync(endpoint.session, "utf8").includes('"brokerOperationId"') ? true : undefined, "continuation");
  if (discard) {
    expect(existsSync(resultFile)).toBe(false);
  } else {
    const result = JSON.parse(readFileSync(resultFile, "utf8"));
    expect(result).toMatchObject({ requestId: "fixture-request", ok: outcome === "committed", beforeVersion: expect.any(String) });
    if (outcome === "committed") expect(result.afterVersion).toEqual(expect.any(String));
  }
  await until(() => existsSync(calls) && readFileSync(calls, "utf8").split("\n").filter(Boolean).length === 1 ? true : undefined, "continuation model call");
  expect(readFileSync(archiveOf(endpoint.session), "utf8")).toBe(history);
  if (outcome === "committed") await until(() => !existsSync(archiveOf(record.source.session)) ? true : undefined, "source archive cleanup");
  resumed.child.kill("SIGKILL");
  await new Promise<void>((done) => resumed.child.once("exit", () => done()));
  const replay = launch(source, arrivalEnv, endpoint.session);
  await until(() => arrivals === 2 ? true : undefined, `replay; stderr=${replay.errors()}`);
  await new Promise((done) => setTimeout(done, 300));
  const entries = readFileSync(endpoint.session, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  expect(entries.filter((entry) => entry.type === "custom_message" && entry.details?.brokerOperationId === record.id)).toHaveLength(1);
  expect(readFileSync(calls, "utf8").trim().split("\n")).toHaveLength(1);
}, 90_000);

test("an unsupported RPC owner refuses a local move without a broker", async () => {
  const { source, target, env } = fixture();
  const process = launch(source, env);
  process.send({ type: "prompt", message: "Move to the target." });
  await until(() => process.output().includes("Local Teleport is unavailable") ? true : undefined, `unsupported owner; stderr=${process.errors()}`);
  expect(process.output()).toContain(target);
  expect(process.output()).toContain("no move occurred");
}, 60_000);
