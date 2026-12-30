import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { writeState } from "./core.ts";
import teleport, { formatRemovedWorktree } from "./index.ts";
import { createEventBus, type ExtensionAPI, type ToolDefinition } from "@earendil-works/pi-coding-agent";

test("the visible move retains its source while the current directory changes", () => {
  let renderCall: ToolDefinition["renderCall"];
  teleport({ events: createEventBus(), registerTool: (definition: ToolDefinition) => { renderCall = definition.renderCall; },
    registerCommand: () => {}, registerEntryRenderer: () => {}, on: () => {} } as unknown as ExtensionAPI);
  const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text } as Parameters<NonNullable<ToolDefinition["renderCall"]>>[1];
  const context = { cwd: "/source" } as Parameters<NonNullable<ToolDefinition["renderCall"]>>[2];
  const component = renderCall!({ action: "jump", target: "/destination" }, theme, context);
  const rerendered = renderCall!({ action: "jump", target: "/destination" }, theme, { ...context, cwd: "/destination", lastComponent: component });
  const output = rerendered.render(120).join("\n");
  expect(output).toContain("/source");
  expect(output).toContain("/destination");
});
test("a move being resumed still renders its original source in a rebuilt component", () => {
  const root = mkdtempSync(join(tmpdir(), "teleport-render-"));
  vi.stubEnv("PI_CODING_AGENT_DIR", root);
  try {
    let renderCall: ToolDefinition["renderCall"];
    teleport({ events: createEventBus(), registerTool: (definition: ToolDefinition) => { renderCall = definition.renderCall; },
      registerCommand: () => {}, registerEntryRenderer: () => {}, on: () => {} } as unknown as ExtensionAPI);
    vi.stubEnv("PI_TELEPORT_LOCAL_MODEL", JSON.stringify({ stateDir: join(root, "teleport/fixture") }));
    writeState(join(root, "teleport/fixture"), { version: 1, history: [], resources: {}, transition: {
      id: "move", phase: "prepared", from: "/source", to: "/destination", sourceSession: "/a", destinationSession: "/b", startedAt: 1,
    } });
    const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text } as Parameters<NonNullable<ToolDefinition["renderCall"]>>[1];
    const context = { cwd: "/destination" } as Parameters<NonNullable<ToolDefinition["renderCall"]>>[2];
    const output = renderCall!({ action: "jump", target: "/destination" }, theme, context).render(120).join("\n");
    expect(output).toContain("/source");
    expect(output).toContain("/destination");
  } finally { vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); }
});
describe("worktree removal output", () => {
  test("does not call a removed history entry a missing argument after session reload", () => {
    let renderCall: ToolDefinition["renderCall"];
    teleport({
      events: createEventBus(),
      registerTool: (definition: ToolDefinition) => { renderCall = definition.renderCall; },
      registerCommand: () => {},
      registerEntryRenderer: () => {},
      on: () => {},
    } as unknown as ExtensionAPI);
    const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text } as Parameters<NonNullable<ToolDefinition["renderCall"]>>[1];
    const context = { cwd: "/repo" } as Parameters<NonNullable<ToolDefinition["renderCall"]>>[2];
    expect(renderCall!({ action: "remove", resourceId: "removed" }, theme, context).render(120).join("\n")).not.toContain("resource required");
  });

  test("shows the path and branch instead of the internal resource id", () => {
    const text = formatRemovedWorktree({
      id: "internal-id",
      owner: "pi-agent-teleport",
      kind: "git-worktree",
      repo: "/repo",
      path: "/repo-worktrees/login-fix",
      branch: "fix/login",
      createdAt: 1,
    });

    expect(text).toBe("Removed worktree /repo-worktrees/login-fix\nBranch: fix/login");
    expect(text).not.toContain("internal-id");
  });
});
