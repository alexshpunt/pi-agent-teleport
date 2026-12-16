import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { getHerdrContext, runCore } from "./herdr.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { createEventBus, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import teleport from "./index.ts";
import { extensionFile } from "./remote.ts";

vi.mock("./herdr.ts", async (original) => ({ ...await original<typeof import("./herdr.ts")>(), getHerdrContext: vi.fn(), runCore: vi.fn() }));
test("a helper arrival rejects a pane label for another operation before readiness", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teleport-helper-arrival-"));
  const commands = new Map<string, any>();
  const packets: any[] = [];
  const server = createServer((socket) => socket.once("data", (data) => { packets.push(JSON.parse(data.toString())); socket.end('{"ok":true}\n'); }));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const file = join(dir, "handoff.json");
  writeFileSync(file, JSON.stringify({ socket: `tcp://127.0.0.1:${port}`, token: "controller-token", operationId: "arrival", helperBinding: { root: "machine/t1", session: "session", operationId: "binding", token: "proof" }, execution: { sessionId: "session", toolCallId: "call", parentToolCallId: "call" } }));
  vi.stubEnv("PI_TELEPORT_HANDOFF", file);
  vi.mocked(getHerdrContext).mockReturnValue({ workspaceId: "space", tabId: "tab", paneId: "pane", session: "test" });
  vi.mocked(runCore).mockReturnValue({ labels: { "herdr.helper-root": JSON.stringify({ root: "machine/t1", session: "session", operationId: "wrong" }) } });
  const ctx = { sessionManager: { getSessionId: () => "session", getBranch: () => [{ type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "call" }] } }] }, ui: { notify: vi.fn() }, shutdown: vi.fn() };
  try {
    teleport({ events: createEventBus(), on: () => {}, registerCommand: (name: string, definition: unknown) => commands.set(name, definition), registerTool: () => {}, registerEntryRenderer: () => {}, getAllTools: () => [{ name: "teleport", sourceInfo: { path: extensionFile } }] } as unknown as ExtensionAPI);
    await commands.get("__teleport_arrival").handler("", ctx);
    expect(packets).toHaveLength(1);
    expect(packets[0]).toMatchObject({ action: "failed", operationId: "arrival" });
    expect(JSON.stringify(packets)).not.toContain("proof");
    expect(ctx.shutdown).toHaveBeenCalledOnce();
  } finally { vi.unstubAllEnvs(); vi.resetAllMocks(); await new Promise<void>((resolve) => server.close(() => resolve())); rmSync(dir, { recursive: true, force: true }); }
});

test("a startup probe rejects a different fallback model before declaring readiness", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teleport-model-"));
  const receipt = join(dir, "ready.json");
  const events = new Map<string, Function>();
  const commands = new Map<string, any>();
  vi.stubEnv("PI_TELEPORT_PREFLIGHT", receipt);
  vi.stubEnv("PI_TELEPORT_EXPECTED_MODEL", JSON.stringify({ provider: "anthropic", id: "claude-sonnet-5-5" }));
  const ctx = {
    model: { provider: "writer", id: "writer" },
    modelRegistry: { find: vi.fn(), getApiKeyAndHeaders: vi.fn().mockResolvedValue({ ok: true, value: {} }) },
    sessionManager: { getSessionFile: () => "/owned/session.jsonl" },
  };
  try {
    teleport({ events: createEventBus(), on: (name: string, fn: Function) => events.set(name, fn), registerCommand: (name: string, definition: unknown) => commands.set(name, definition), registerTool: () => {}, registerEntryRenderer: () => {}, getAllTools: () => [{ name: "teleport", sourceInfo: { path: extensionFile } }] } as unknown as ExtensionAPI);
    await commands.get("__teleport_arrival").handler("", ctx);
    const result = JSON.parse(readFileSync(receipt, "utf8"));
    expect(result.ok).toBe(false);
    expect(ctx.modelRegistry.getApiKeyAndHeaders).not.toHaveBeenCalled();
  } finally { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); }
});


test("a remote arrival with a fallback model reports failure and shuts down without committing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teleport-model-arrival-"));
  const events = new Map<string, Function>();
  const commands = new Map<string, any>();
  let packet: any;
  const server = createServer((socket) => socket.once("data", (data) => { packet = JSON.parse(data.toString()); socket.end('{"ok":true}\n'); }));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const file = join(dir, "handoff.json");
  writeFileSync(file, JSON.stringify({ socket: `tcp://127.0.0.1:${port}`, token: "test-token", operationId: "owned", expectedModel: { provider: "anthropic", id: "claude-sonnet-5-5" }, execution: { sessionId: "session", toolCallId: "call", parentToolCallId: "call" } }));
  vi.stubEnv("PI_TELEPORT_HANDOFF", file);
  vi.mocked(getHerdrContext).mockReturnValue({ workspaceId: "space", tabId: "tab", paneId: "pane", session: "test" });
  const ctx = { model: { provider: "writer", id: "writer" }, modelRegistry: { find: vi.fn(), getApiKeyAndHeaders: vi.fn() }, sessionManager: { getSessionId: () => "session", getBranch: () => [{ type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "call" }] } }] }, ui: { notify: vi.fn() }, shutdown: vi.fn() };
  try {
    teleport({ events: createEventBus(), on: (name: string, fn: Function) => events.set(name, fn), registerCommand: (name: string, definition: unknown) => commands.set(name, definition), registerTool: () => {}, registerEntryRenderer: () => {}, getAllTools: () => [{ name: "teleport", sourceInfo: { path: extensionFile } }] } as unknown as ExtensionAPI);
    await commands.get("__teleport_arrival").handler("", ctx);
    expect(packet).toMatchObject({ action: "failed", operationId: "owned", token: "test-token" });
    expect(ctx.shutdown).toHaveBeenCalledOnce();
    expect(ctx.modelRegistry.getApiKeyAndHeaders).not.toHaveBeenCalled();
  } finally { vi.unstubAllEnvs(); vi.resetAllMocks(); await new Promise<void>((resolve) => server.close(() => resolve())); rmSync(dir, { recursive: true, force: true }); }
});
