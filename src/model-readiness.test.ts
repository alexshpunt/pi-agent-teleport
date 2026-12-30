import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, vi } from "vitest";
import { createEventBus, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import teleport from "./index.ts";

const extensionFile = fileURLToPath(new URL("./index.ts", import.meta.url));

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
