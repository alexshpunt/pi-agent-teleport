import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createEventBus, type ExtensionAPI, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import teleport from "./index.ts";
import { readState, writeState } from "./core.ts";
import { getHerdrContext } from "./herdr.ts";
import { probeRemote, remoteMachine, startRemoteMove, UnknownRemoteOutcome } from "./remote.ts";
import { preflightSession } from "./readiness.ts";

vi.mock("./herdr.ts", async (original) => ({ ...await original<typeof import("./herdr.ts")>(), getHerdrContext: vi.fn(), assertHerdrContext: vi.fn() }));
vi.mock("./remote.ts", async (original) => ({ ...await original<typeof import("./remote.ts")>(), probeRemote: vi.fn(), remoteMachine: vi.fn(), startRemoteMove: vi.fn() }));
vi.mock("./readiness.ts", async (original) => ({ ...await original<typeof import("./readiness.ts")>(), preflightSession: vi.fn() }));
let root: string;
beforeEach(() => { vi.resetAllMocks(); mkdirSync(resolve(".tmp"), { recursive: true }); root = mkdtempSync(resolve(".tmp/deferred-")); vi.stubEnv("PI_CODING_AGENT_DIR", join(root, "agent")); });
afterEach(() => { vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); });

async function fixture() {
  const header = { type: "session", version: 3, id: "owned-session", cwd: root };
  const entries: any[] = [{ type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "root" }] } }];
  const file = join(root, "source.jsonl");
  writeFileSync(file, JSON.stringify(header) + "\n");
  const events = new Map<string, Function>();
  const commands = new Map<string, any>();
  let tool: ToolDefinition;
  let command = "";
  const messages: any[] = [];
  const ctx = {
    model: { provider: "test", id: "model" },
    cwd: root,
    mode: "rpc",
    sessionManager: { getSessionId: () => header.id, getHeader: () => header, getSessionFile: () => file, getSessionName: () => undefined, getEntries: () => entries, getBranch: () => entries },
    ui: { notify: vi.fn(), setStatus: vi.fn() }, isIdle: () => true, switchSession: vi.fn(async () => ({ cancelled: true })), shutdown: vi.fn(),
  };
  teleport({
    events: createEventBus(),
    on: (name: string, fn: Function) => {
      const previous = events.get(name);
      events.set(name, previous ? (...args: any[]) => { previous(...args); return fn(...args); } : fn);
    },
    registerCommand: (name: string, definition: any) => { commands.set(name, definition); },
    registerTool: (definition: ToolDefinition) => { tool = definition; }, registerEntryRenderer: () => {},
    getThinkingLevel: () => "off",
    getAllTools: () => [{ name: "bash", exposure: "direct" }],
    appendEntry: (customType: string, data: unknown) => entries.push({ type: "custom", customType, data }),
    sendUserMessage: (text: string) => { command = text; },
    sendMessage: (message: any) => { messages.push(message); events.get("message_end")!({ message: { ...message, role: "custom" } }, ctx); },
  } as unknown as ExtensionAPI);
  await events.get("session_start")!({}, ctx);
  async function queue(target: string) {
    await events.get("tool_execution_start")!({ toolCallId: "root", toolName: "teleport" }, ctx);
    const receipt = await tool!.execute("root", { action: "jump", target }, undefined, undefined, ctx as any);
    await events.get("tool_execution_end")!({ toolCallId: "root" }, ctx);
    await events.get("agent_settled")!({}, ctx);
    expect(receipt).toMatchObject({ details: { action: "jump", target, execution: { sessionId: "owned-session", toolCallId: "root", parentToolCallId: "root" } }, terminate: true });
    await commands.get("__teleport_internal").handler(command.split(" ")[1], ctx);
  }
  return { ctx, file, entries, messages, queue, tool: tool!, events, command: () => command, stateDir: join(root, "agent", "teleport", header.id) };
}

test.each(["jump", "back"] as const)("managed RPC refuses a local %s before queueing", async (action) => {
  vi.stubEnv("PI_HERDR_RPC_OWNER", String(process.ppid));
  const f = await fixture();
  const target = join(root, "target");
  mkdirSync(target);
  if (action === "back") {
    const state = readState(f.stateDir);
    state.history.push({ from: target, to: root, at: 1, status: "completed" });
    writeState(f.stateDir, state);
  }
  await f.events.get("tool_execution_start")!({ toolCallId: "root", toolName: "teleport" }, f.ctx);
  await expect(f.tool.execute("root", { action, ...(action === "jump" ? { target } : {}) }, undefined, undefined, f.ctx as any)).rejects.toThrow(target);
  await f.events.get("agent_settled")!({}, f.ctx);
  expect(f.command()).toBe("");
  expect(f.messages).toHaveLength(0);
  expect(f.ctx.switchSession).not.toHaveBeenCalled();
  expect(vi.mocked(preflightSession)).not.toHaveBeenCalled();
});

test("managed RPC preserves a recorded remote return route", async () => {
  vi.stubEnv("PI_HERDR_RPC_OWNER", String(process.ppid));
  const f = await fixture();
  const previous = join(root, "previous");
  const state = readState(f.stateDir);
  state.history.push({ from: previous, to: root, at: 1, status: "completed" });
  state.returnRoute = { previous, socket: "socket", token: "token", operationId: "operation" };
  writeState(f.stateDir, state);
  await f.events.get("tool_execution_start")!({ toolCallId: "root", toolName: "teleport" }, f.ctx);
  const receipt = await f.tool.execute("root", { action: "back" }, undefined, undefined, f.ctx as any);
  expect(receipt).toMatchObject({ terminate: true, details: { action: "back" } });
});

test.each(["tui", "unowned"] as const)("local moves remain available in %s sessions", async (kind) => {
  vi.stubEnv("PI_HERDR_RPC_OWNER", String(kind === "tui" ? process.ppid : process.ppid + 1));
  vi.stubEnv("PI_HERDR_TELEPORT_SOCKET", join(root, "inherited.sock"));
  vi.stubEnv("PI_HERDR_TELEPORT_TOKEN", "inherited-token");
  const f = await fixture();
  if (kind === "tui") f.ctx.mode = "interactive";
  const target = join(root, "target");
  mkdirSync(target);
  await f.queue(target);
  expect(f.ctx.switchSession).toHaveBeenCalledOnce();
});

test.each([true, false])("an uncertain remote outcome keeps its fence and does not wake a competing model (%s)", async (uncertain) => {
  vi.stubEnv("PI_HERDR_RPC_OWNER", String(process.ppid));
  vi.mocked(getHerdrContext).mockReturnValue({ paneId: "pane", workspaceId: "workspace", tabId: "tab", session: "test" });
  vi.mocked(remoteMachine).mockReturnValue({ machine: "worker", remoteSession: "worker-session" });
  vi.mocked(probeRemote).mockReturnValue({ fingerprint: "same", worker: "/remote/bridge.ts", agentDir: "/remote/agent", platform: "linux", version: "1.3.0", command: ["/usr/bin/node", "/remote/pi.js"], core: { backend: "app", session: "worker-session", workspaceId: "", tabId: "", paneId: "" } });
  vi.mocked(startRemoteMove).mockRejectedValue(uncertain ? new UnknownRemoteOutcome("Inspect the commit receipt.") : new Error("Destination refused readiness."));
  const f = await fixture();
  await f.queue("ssh://worker/target");
  expect(readFileSync(f.file, "utf8")).toContain("owned-session");
  expect(f.ctx.shutdown).not.toHaveBeenCalled();
  expect(!!readState(f.stateDir).pendingRemote).toBe(uncertain);
  expect(f.messages).toHaveLength(uncertain ? 0 : 1);
  expect(f.entries.at(-1).data).toMatchObject({ sessionId: "owned-session", toolCallId: "root", parentToolCallId: "root", status: uncertain ? "uncertain" : "failed" });
  expect(vi.mocked(startRemoteMove).mock.calls[0][0].execution).toEqual({ sessionId: "owned-session", toolCallId: "root", parentToolCallId: "root" });
});

test("a local move in Herdr preflights and switches in the existing terminal", async () => {
  vi.mocked(getHerdrContext).mockReturnValue({ paneId: "pane", workspaceId: "workspace", tabId: "tab", session: "test" });
  const f = await fixture();
  const target = join(root, "target");
  mkdirSync(target);
  await f.queue(target);
  expect(vi.mocked(preflightSession).mock.calls[0][0]).toMatchObject({ target });
  expect(f.ctx.switchSession).toHaveBeenCalledOnce();
  expect(f.ctx.shutdown).not.toHaveBeenCalled();
  expect(readFileSync(f.file, "utf8")).toContain("owned-session");
});
test("a cancelled local move restores the process working directory", async () => {
  const f = await fixture();
  const target = join(root, "target");
  mkdirSync(target);
  const original = process.cwd();
  let duringSwitch = "";
  f.ctx.switchSession.mockImplementation(async () => {
    duringSwitch = process.cwd();
    return { cancelled: true };
  });
  await f.queue(target);
  expect(duringSwitch).toBe(target);
  expect(process.cwd()).toBe(original);
});
test("a cancelled local switch retains the source and reports failure rather than completion", async () => {
  const f = await fixture();
  const target = join(root, "target");
  mkdirSync(target);
  await f.queue(target);
  expect(readFileSync(f.file, "utf8")).toContain("owned-session");
  expect(readState(f.stateDir).transition).toBeUndefined();
  expect(f.entries.at(-1).data).toMatchObject({ parentToolCallId: "root", status: "failed", text: "Teleport failed: Teleport was cancelled." });
  expect(f.messages).toHaveLength(1);
});

test("a destination that cannot start leaves the session untouched and reports its exact reason", async () => {
  vi.mocked(preflightSession).mockRejectedValue(new Error("Destination Pi exited before it was ready (exit code 3).\nDestination output:\nsettings.json: Unexpected token"));
  const f = await fixture();
  const target = join(root, "target");
  mkdirSync(target);
  await f.queue(target);
  expect(vi.mocked(preflightSession).mock.calls[0][0]).toMatchObject({ target });
  expect(f.ctx.switchSession).not.toHaveBeenCalled();
  expect(f.ctx.shutdown).not.toHaveBeenCalled();
  expect(readState(f.stateDir).transition).toBeUndefined();
  expect(f.entries.at(-1).data).toMatchObject({ status: "failed" });
  expect(f.entries.at(-1).data.text).toContain("settings.json: Unexpected token");
  expect(f.messages[0].content).toContain("settings.json: Unexpected token");
});