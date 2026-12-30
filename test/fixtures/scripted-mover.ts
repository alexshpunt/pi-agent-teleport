import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";

/**
 * A local model that calls teleport when the user says `jump <folder>` or `back`. MOVER_ON_SWITCH stops
 * a move when its destination is ready but not committed: `cancel` refuses the switch, `kill` ends Pi.
 */
export default function scriptedMover(pi: ExtensionAPI) {
  let calls = 0;
  pi.on("session_before_switch", () => {
    if (process.env.MOVER_ON_SWITCH === "kill") process.kill(process.pid, "SIGKILL");
    return { cancel: process.env.MOVER_ON_SWITCH === "cancel" };
  });
  pi.registerProvider("mover", {
    name: "Scripted mover",
    baseUrl: "http://mover.invalid",
    apiKey: "local",
    api: "openai-completions",
    models: [{ id: "mover", name: "mover", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 4096 }],
    streamSimple: (model, context) => {
      const stream = createAssistantMessageEventStream();
      const last = context.messages.at(-1);
      const text = last?.role !== "user" ? "" : typeof last.content === "string" ? last.content : last.content.map((part) => part.type === "text" ? part.text : "").join("");
      const move: Record<string, string> | undefined = text.startsWith("jump ") ? { action: "jump", target: text.slice("jump ".length) } : text === "back" ? { action: "back" } : undefined;
      const message: AssistantMessage = {
        role: "assistant", content: move ? [{ type: "toolCall", id: `move-${++calls}-${Date.now()}`, name: "teleport", arguments: move }] : [{ type: "text", text: "Done." }],
        api: model.api, provider: model.provider, model: model.id, stopReason: move ? "toolUse" : "stop", timestamp: Date.now(),
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      };
      queueMicrotask(() => {
        stream.push({ type: "start", partial: message });
        stream.push({ type: "done", reason: move ? "toolUse" : "stop", message });
        stream.end();
      });
      return stream;
    },
  });
}
