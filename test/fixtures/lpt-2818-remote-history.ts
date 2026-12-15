import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { writeState } from "../../src/core.ts";

// A saved return route is enough to exercise the return decision; no remote service is contacted.
export default function seedRemoteHistory(pi: ExtensionAPI) {
  pi.on("session_start", (_event, ctx) => {
    const directory = join(process.env.PI_CODING_AGENT_DIR!, "teleport", ctx.sessionManager.getSessionId());
    const previous = "ssh://lpt2818-test/previous";
    writeState(directory, {
      version: 1, resources: {}, history: [{ from: previous, to: ctx.cwd, at: 1, status: "completed" }],
      returnRoute: { previous, socket: "/missing/lpt2818-test.sock", token: "fixture", operationId: "fixture" },
    });
  });
}
