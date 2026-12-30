import { expect, test } from "vitest";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { OUTCOME_TYPE, ownsExecution, registerTeleportOutput, type TeleportOutcome } from "./output.ts";

function fixture() {
  const entries: any[] = [{ type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "root" }] } }];
  let sessionId = "session";
  let onMessage: (event: any, ctx: ExtensionContext) => void = () => {};
  const ctx = { sessionManager: { getSessionId: () => sessionId, getBranch: () => entries } } as unknown as ExtensionContext;
  registerTeleportOutput({
    registerEntryRenderer: () => {},
    appendEntry: (customType: string, data: TeleportOutcome) => entries.push({ type: "custom", customType, data }),
    on: (_event: string, handler: typeof onMessage) => { onMessage = handler; },
  } as unknown as ExtensionAPI);
  const deliver = (delivered: TeleportOutcome) => onMessage({ message: { role: "custom", customType: "pi-agent-teleport-continuation", display: false, content: "Full model continuation", details: { outcome: delivered } } }, ctx);
  return { ctx, entries, deliver, switchSession: (id: string) => { sessionId = id; } };
}
const outcome: TeleportOutcome = { sessionId: "session", toolCallId: "leaf", parentToolCallId: "root", status: "completed", text: "Agent teleported: source → destination" };

test("a hidden continuation publishes one display-only entry, even if its notification repeats", () => {
  const f = fixture();
  f.deliver(outcome);
  f.deliver(outcome);
  expect(f.entries.filter((entry) => entry.customType === OUTCOME_TYPE)).toEqual([{ type: "custom", customType: OUTCOME_TYPE, data: outcome }]);
});

test("a different session or abandoned branch never acquires a late result", () => {
  const f = fixture();
  f.switchSession("other-session");
  expect(ownsExecution(f.ctx, outcome)).toBe(false);
  f.deliver(outcome);
  f.switchSession("session");
  f.entries.splice(0);
  expect(ownsExecution(f.ctx, outcome)).toBe(false);
  f.deliver(outcome);
  expect(f.entries).toEqual([]);
});

test("a missing visible root is not guessed from the leaf execution ID", () => {
  const f = fixture();
  const unlinked = { ...outcome, parentToolCallId: undefined };
  expect(ownsExecution(f.ctx, unlinked)).toBe(false);
  f.deliver(unlinked);
  expect(f.entries).toHaveLength(1);
});
