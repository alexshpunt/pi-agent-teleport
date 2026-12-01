import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { abortArrival, assertReadyProcess, commitArrival, confirmHelperOwnership, returnConnection, stageArrival, watchArrival } from "./bridge.ts";
import { readState, writeState } from "./core.ts";
import { runCore, runHerdr } from "./herdr.ts";
import { runtimeFingerprint, UnknownRemoteOutcome } from "./remote.ts";

vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  return { ...actual, writeFileSync: vi.fn(actual.writeFileSync) };
});
vi.mock("./herdr.ts", async (original) => ({ ...await original<typeof import("./herdr.ts")>(), runHerdr: vi.fn(), runCore: vi.fn(() => ({})) }));
test("an unstable process snapshot is inconclusive, not a foreign process", () => {
  expect(() => assertReadyProcess({ shell_owns_foreground: false, foreground_processes: [] }, 42, "/source", "/source/session")).toThrow(UnknownRemoteOutcome);
  expect(() => assertReadyProcess({ shell_owns_foreground: false, foreground_processes: [{ pid: 99, cwd: "/source", argv: ["other"] }] }, 42, "/source", "/source/session")).toThrowError();
  expect(() => assertReadyProcess({ shell_owns_foreground: false, foreground_processes: [{ pid: 42, cwd: "/source", argv: ["pi"] }] }, 42, "/source", "/source/session")).not.toThrow();
});
test("a returning session drops the App route of the move that brought its source, which ended with that source", () => {
  const source = { backend: "app" as const, paneId: "t1", workspaceId: "sp1", tabId: "tb1", session: "default", appMachine: "laptop-wsl",
    appRoute: { socket: "/tmp/pi-teleport-old/return.sock", token: "secret", operationId: "earlier-move" } };
  const connection = returnConnection(source);
  expect(connection).not.toHaveProperty("appRoute");
  expect(connection).toMatchObject({ backend: "app", paneId: "t1", appMachine: "laptop-wsl" });
  expect(source.appRoute.operationId).toBe("earlier-move");
});
const fixtures: string[] = [];
let originalAgentDir: string | undefined;
beforeEach(() => { originalAgentDir = process.env.PI_CODING_AGENT_DIR; vi.clearAllMocks(); });
afterEach(async () => {
  const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
  vi.mocked(fs.writeFileSync).mockImplementation(actual.writeFileSync);
  if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
  fixtures.splice(0).forEach((path) => fs.rmSync(path, { recursive: true, force: true }));
});

// Recovery does not depend on the destination receiving an acknowledgement over the return channel.
const ownershipIdentity = { operationId: "arrival", sessionId: "pi", fingerprint: "build", cwd: "/app", sessionFile: "/app/session.jsonl", paneId: "t9", agentDir: "/agent" };
test("confirms committed ownership on the destination even when the first observation is lost", async () => {
  let reads = 0;
  const observe = async () => {
    reads++;
    if (reads === 1) throw new Error("fixture: SSH disconnected");
    if (reads === 2) return { exited: false };
    return { exited: false, receipt: { ...ownershipIdentity, pid: 12, bindingOperationId: "move" } };
  };
  await confirmHelperOwnership(ownershipIdentity, "move", 12, observe, async () => {});
  expect(reads).toBe(3);
});

test("does not retire the source on the receipt of an unrelated arrival", async () => {
  await expect(confirmHelperOwnership(ownershipIdentity, "move", 12, async () => ({
    exited: false, receipt: { ...ownershipIdentity, pid: 99, bindingOperationId: "move" },
  }))).rejects.toBeInstanceOf(Error);
});

function arrival(configure?: (input: Parameters<typeof stageArrival>[0], stateDir: string) => void) {
  fs.mkdirSync(resolve(".tmp"), { recursive: true });
  const root = fs.mkdtempSync(resolve(".tmp/arrival-"));
  fixtures.push(root);
  const cwd = join(root, "plain-directory");
  fs.mkdirSync(cwd);
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  vi.mocked(runHerdr).mockImplementation((_context, args) => {
    if (args[0] === "workspace" && args[1] === "create") return {
      workspace: { workspace_id: "w2" }, tab: { tab_id: "w2:t1", workspace_id: "w2" }, root_pane: { pane_id: "w2:p1", workspace_id: "w2", tab_id: "w2:t1" },
    };
    return { type: "ok" };
  });
  const sessionId = `test-${randomUUID()}`;
  const stateDir = join(process.env.PI_CODING_AGENT_DIR, "teleport", sessionId);
  const previous = readState(stateDir);
  previous.history.push({ from: "/earlier", to: "/source", at: 1, status: "completed" });
  writeState(stateDir, previous);
  const input: Parameters<typeof stageArrival>[0] = {
    operationId: randomUUID(), sessionId, sourcePlatform: "linux", sourceBashHidden: false, expectedModel: { provider: "test", id: "model", thinkingLevel: "off" },
    execution: { sessionId, toolCallId: "move", parentToolCallId: "move" },
    sessionText: JSON.stringify({ type: "session", version: 3, id: sessionId, cwd: "/source" }) + "\n",
    path: cwd, state: previous, connection: { session: "test", workspaceId: "", paneId: "", tabId: "" },
    callback: { socket: "/private/controller.sock", token: "private-token" }, fingerprint: runtimeFingerprint(), from: "/source", to: cwd,
  };
  configure?.(input, stateDir);
  const prepared = stageArrival(input);
  return { prepared, stateDir, previous };
}

test("a delegated arrival labels its exact session without exposing its private proof", () => {
  const proof = "private-proof";
  const { prepared } = arrival((input) => {
    input.helperBinding = { root: "machine/t1", session: input.sessionId, operationId: "binding-op", token: proof };
  });
  const call = vi.mocked(runCore).mock.calls.find(([, args]) => args[0] === "label");
  expect(call).toBeDefined();
  const args = call![1];
  expect(args[1]).toBe(prepared.location.paneId);
  expect(JSON.parse(args[2].slice("herdr.helper-root=".length))).toEqual({ root: "machine/t1", session: prepared.sessionId, operationId: "binding-op" });
  expect(args[2]).not.toContain(proof);
  const handoff = JSON.parse(fs.readFileSync(join(prepared.dir, "handoff.json"), "utf8"));
  expect(handoff.helperBinding.token).toBe(proof);
  expect(fs.statSync(join(prepared.dir, "handoff.json")).mode & 0o777).toBe(0o600);
  abortArrival(prepared);
});

test("a helper binding for another session cannot stage an arrival", () => {
  expect(() => arrival((input) => {
    input.helperBinding = { root: "machine/t1", session: "wrong", operationId: "binding-op", token: "private-proof" };
  })).toThrow();
});

test("an asynchronous native observation confirms a command's exit without overlapping polls", async () => {
  vi.useFakeTimers();
  try {
    let release!: () => void;
    const first = new Promise<void>((resolve) => { release = resolve; });
    let polls = 0;
    const watch = watchArrival({
      observe: async () => {
        polls++;
        if (polls === 1) { await first; return { shell_pid: 10, foreground_process_group_id: 20, foreground_processes: [{ pid: 20 }] }; }
        return { shell_pid: 10, foreground_process_group_id: 10, foreground_processes: [{ pid: 10 }] };
      },
      output: async () => undefined,
    });
    let failure: unknown;
    const settled = watch.ready.catch((error) => { failure = error; });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(polls).toBe(1);
    release();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(failure).toBeInstanceOf(Error);
    watch.resolve();
    await settled;
  } finally { vi.useRealTimers(); }
});

test("a live arrival stays pending until startup confirms readiness", async () => {
  vi.useFakeTimers();
  try {
    const watch = watchArrival({
      observe: () => ({ shell_pid: 10, foreground_process_group_id: 20, foreground_processes: [{ pid: 20, cwd: "/destination" }] }),
      output: () => undefined,
    });
    let completed = false;
    const result = watch.ready.then(() => { completed = true; });
    await vi.advanceTimersByTimeAsync(240_000);
    expect(completed).toBe(false);
    watch.resolve();
    await result;
    expect(completed).toBe(true);
  } finally { vi.useRealTimers(); }
});

test("waiting for a shell to launch Pi has no elapsed-time failure", async () => {
  vi.useFakeTimers();
  try {
    const watch = watchArrival({
      observe: () => ({ shell_pid: 10, foreground_process_group_id: 10 }),
      output: () => undefined,
    });
    let settled = false;
    const result = watch.ready.then(() => { settled = true; }, () => { settled = true; });
    await vi.advanceTimersByTimeAsync(180_000);
    expect(settled).toBe(false);
    watch.resolve();
    await result;
  } finally { vi.useRealTimers(); }
});
test("a temporary observation failure does not reject a living arrival", async () => {
  vi.useFakeTimers();
  try {
    const watch = watchArrival({ observe: () => { throw new Error("Observation unavailable"); }, output: () => undefined });
    let settled = false;
    const result = watch.ready.then(() => { settled = true; }, () => { settled = true; });
    await vi.advanceTimersByTimeAsync(12_000);
    expect(settled).toBe(false);
    watch.resolve();
    await result;
    expect(settled).toBe(true);
  } finally { vi.useRealTimers(); }
});

test("a confirmed process exit or explicit rejection still fails the arrival", async () => {
  vi.useFakeTimers();
  try {
    let exited = false;
    const watch = watchArrival({
      observe: () => exited ? { shell_pid: 10, foreground_process_group_id: 10 } : { shell_pid: 10, foreground_process_group_id: 20, foreground_processes: [{ pid: 20 }] },
      output: () => "fixture-destination-failure",
    });
    const failure = watch.ready.catch((error) => error);
    await vi.advanceTimersByTimeAsync(2_000);
    exited = true;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await failure).toBeInstanceOf(Error);
    expect((await failure).message).toContain("fixture-destination-failure");
    const rejected = watchArrival({ observe: () => undefined, output: () => undefined });
    const reason = new Error("fixture-explicit-rejection");
    const result = rejected.ready.catch((error) => error);
    rejected.reject(reason);
    expect(await result).toBe(reason);
  } finally { vi.useRealTimers(); }
});

test("an arrival does not publish completed history before destination readiness", () => {
  const { prepared, stateDir, previous } = arrival();
  expect(readState(stateDir)).toEqual(previous);
  abortArrival(prepared);
  expect(readState(stateDir)).toEqual(previous);
});

test("a marker-publication failure restores the exact prior state before removing the destination", async () => {
  const { prepared, stateDir, previous } = arrival();
  const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
  vi.mocked(fs.writeFileSync).mockImplementation(((path: fs.PathOrFileDescriptor, ...args: unknown[]) => {
    if (String(path).includes("/committed.json.")) throw new Error("Disk full publishing commit marker");
    return (actual.writeFileSync as (...args: unknown[]) => void)(path, ...args);
  }) as typeof fs.writeFileSync);
  expect(() => commitArrival(prepared)).toThrow("Disk full");
  expect(readState(stateDir).active?.sessionFile).toBe(prepared.sessionFile);
  abortArrival(prepared);
  expect(readState(stateDir)).toEqual(previous);
  expect(fs.existsSync(prepared.dir)).toBe(false);
  vi.mocked(fs.writeFileSync).mockImplementation(actual.writeFileSync);
});

test("authenticated recovery can replace only the exact unchanged dormant source", () => {
  const { prepared, stateDir, previous } = arrival((input, stateDir) => {
    const source = join(stateDir, "retained-source.jsonl");
    fs.writeFileSync(source, input.sessionText);
    const operationId = randomUUID();
    input.state.active = { cwd: "/source", sessionFile: source };
    input.state.pendingRemote = { id: operationId, receipt: "/private/receipt.json" };
    writeState(stateDir, input.state);
    input.dormantSource = { operationId, sessionFile: source, cwd: "/source", snapshot: input.sessionText };
  });
  expect(fs.existsSync(previous.active!.sessionFile)).toBe(true);
  expect(readState(stateDir)).toEqual(previous);
  abortArrival(prepared);
  expect(fs.existsSync(previous.active!.sessionFile)).toBe(true);
});

test("a changed retained source cannot be replaced during return recovery", () => {
  expect(() => arrival((input, stateDir) => {
    const source = join(stateDir, "retained-source.jsonl");
    fs.writeFileSync(source, input.sessionText + "changed conversation\n");
    const operationId = randomUUID();
    input.state.active = { cwd: "/source", sessionFile: source };
    input.state.pendingRemote = { id: operationId, receipt: "/private/receipt.json" };
    writeState(stateDir, input.state);
    input.dormantSource = { operationId, sessionFile: source, cwd: "/source", snapshot: input.sessionText };
  })).toThrow("already has a resumable copy");
  expect(runHerdr).not.toHaveBeenCalled();
});
/** A retained source whose cleanup gave up waiting for its Pi, which ran as `sourcePid`. */
function abandonedSource(input: Parameters<typeof stageArrival>[0], stateDir: string, sourcePid: number): string {
  const source = join(stateDir, "retained-source.jsonl");
  fs.writeFileSync(source, input.sessionText);
  const stat = fs.lstatSync(source);
  const cleanup = join(stateDir, "cleanup", randomUUID());
  fs.mkdirSync(cleanup, { recursive: true });
  fs.writeFileSync(join(cleanup, "session.json"), JSON.stringify({ sourcePid, sessionFile: source, dev: stat.dev, ino: stat.ino }));
  input.state.active = { cwd: "/source", sessionFile: source };
  writeState(stateDir, input.state);
  return source;
}

test("an arrival retires a retained source whose cleanup gave up after its Pi exited", () => {
  const exited = spawnSync(process.execPath, ["-e", ""]).pid!;
  let source = "";
  const { prepared, stateDir } = arrival((input, stateDir) => { source = abandonedSource(input, stateDir, exited); });
  expect(fs.existsSync(source)).toBe(false);
  expect(fs.existsSync(prepared.sessionFile)).toBe(true);
  expect(readState(stateDir).active?.sessionFile).toBe(source);
});

test("a retained source whose Pi still runs keeps blocking an arrival", () => {
  let source = "";
  expect(() => arrival((input, stateDir) => { source = abandonedSource(input, stateDir, process.pid); })).toThrow("already has a resumable copy");
  expect(fs.existsSync(source)).toBe(true);
});

test("a retained source replaced after its cleanup gave up keeps blocking an arrival", () => {
  const exited = spawnSync(process.execPath, ["-e", ""]).pid!;
  let source = "";
  expect(() => arrival((input, stateDir) => {
    source = abandonedSource(input, stateDir, exited);
    // A new file takes another inode while the recorded one still exists.
    fs.writeFileSync(`${source}.new`, input.sessionText);
    fs.renameSync(`${source}.new`, source);
  })).toThrow("already has a resumable copy");
  expect(fs.existsSync(source)).toBe(true);
});
test("arrival transfers the source shell availability to the destination", () => {
  const { prepared } = arrival((input) => { input.sourcePlatform = "win32"; input.sourceBashHidden = true; });
  const handoff = JSON.parse(fs.readFileSync(join(prepared.dir, "handoff.json"), "utf8"));
  expect(handoff).toMatchObject({ sourcePlatform: "win32", sourceBashHidden: true });
});
test("arrival receipts preserve the exact leaf and visible root without publishing early", () => {
  const { prepared, stateDir, previous } = arrival((input, stateDir) => {
    input.execution = { sessionId: input.sessionId, toolCallId: "outer/1/2", parentToolCallId: "outer" };
    input.state.returnRoute = { socket: "/private/return.sock", token: "return-token", operationId: "outward", previous: "/source" };
    writeState(stateDir, input.state);
  });
  const handoff = JSON.parse(fs.readFileSync(join(prepared.dir, "handoff.json"), "utf8"));
  expect(handoff.execution).toEqual({ sessionId: prepared.sessionId, toolCallId: "outer/1/2", parentToolCallId: "outer" });
  expect(handoff).toMatchObject({ operationId: prepared.operationId, sessionId: prepared.sessionId, socket: "/private/controller.sock", token: "private-token" });
  expect(readState(stateDir)).toEqual(previous);
  commitArrival(prepared);
  expect(readState(stateDir).returnRoute).toEqual(previous.returnRoute);
});
test("a committed arrival cannot be rolled back", () => {
  const { prepared, stateDir } = arrival();
  commitArrival(prepared);
  expect(readState(stateDir).active?.sessionFile).toBe(prepared.sessionFile);
  expect(() => abortArrival(prepared)).toThrow("already committed");
  expect(fs.existsSync(prepared.sessionFile)).toBe(true);
});
