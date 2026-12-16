import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function restartTrigger(pi: ExtensionAPI) {
  pi.registerCommand("test-restart", {
    description: "Start a broker restart from an idle RPC command",
    handler: async () => {
      let api: { version: 1; restart(request: { requestId: string; resultFile: string; beforeVersion: string; discardResult?: boolean }): Promise<void> } | undefined;
      pi.events.emit("teleport:restart-api", { provide(value: typeof api) { api = value; } });
      if (!api) throw new Error("Restart API unavailable");
      void api.restart({ requestId: "fixture-request", resultFile: process.env.BROKER_TEST_RESULT!, beforeVersion: "ignored", discardResult: process.env.BROKER_TEST_DISCARD === "1" }).catch(() => {});
    },
  });
}
