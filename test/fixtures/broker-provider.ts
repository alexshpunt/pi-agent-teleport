import { appendFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";

// A deterministic provider for real RPC processes. The source asks to move once;
// a resumed process answers without making another tool call.
export default function brokerProvider(pi: ExtensionAPI) {
  let calls = 0;
  pi.registerProvider("broker-test", {
    name: "Broker test", baseUrl: "http://unused.invalid", apiKey: "local", api: "openai-completions",
    models: [{ id: process.env.BROKER_TEST_MISSING_MODEL ? "other-model" : "model", name: "model", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 4096 }],
    streamSimple(model) {
      if (process.env.BROKER_TEST_CALLS) appendFileSync(process.env.BROKER_TEST_CALLS, "call\n");
      const stream = createAssistantMessageEventStream();
      const move = !process.env.BROKER_TEST_RESUMED && calls++ === 0;
      const message: AssistantMessage = {
        role: "assistant", content: move ? [{ type: "toolCall", id: "move", name: "teleport", arguments: { action: "jump", target: process.env.BROKER_TEST_TARGET! } }] : [{ type: "text", text: "Broker continuation completed." }],
        api: model.api, provider: model.provider, model: model.id, stopReason: move ? "toolUse" : "stop", timestamp: Date.now(),
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      };
      queueMicrotask(() => { stream.push({ type: "start", partial: message }); stream.push({ type: "done", reason: move ? "toolUse" : "stop", message }); stream.end(); });
      return stream;
    },
  });
}
