import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { writeState } from "../../src/core.ts";

// Capture Pi's actual initial workspace, which the shared test runner may relocate.
export default function seedRemoteHistory(pi: ExtensionAPI) {
  pi.on("before_agent_start", (_event, ctx) => {
    writeFileSync(join(ctx.cwd, "initial-session.json"), JSON.stringify({ cwd: ctx.cwd, session: ctx.sessionManager.getSessionId() }));
    if (process.env.LPT2818_ACTION !== "back") return;
    const directory = join(process.env.PI_CODING_AGENT_DIR!, "teleport", ctx.sessionManager.getSessionId());
    const previous = "ssh://lpt2818-test/previous";
    writeState(directory, {
      version: 1, resources: {}, history: [{ from: previous, to: ctx.cwd, at: 1, status: "completed" }],
      returnRoute: { previous, socket: "/missing/lpt2818-test.sock", token: "fixture", operationId: "fixture" },
    });
  });
}
