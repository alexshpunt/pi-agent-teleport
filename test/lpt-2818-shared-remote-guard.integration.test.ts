import { mkdtemp, mkdir, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, test } from "vitest";
import { assistantMessage, getToolExecution, getToolResultText, PiIntegrationTest, testArtifactsDir, text, toolCall } from "pi-coding-agent-test";

const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))));

for (const action of ["jump", "back"] as const) {
  test(`shared Pi refuses remote ${action} before staging while the TUI path can proceed`, async () => {
    const root = await mkdtemp(join(tmpdir(), "lpt-2818-remote-guard-"));
    roots.push(root);
    async function run(shared: boolean) {
      const cwd = join(root, shared ? "shared" : "tui");
      const agent = join(cwd, "agent");
      await mkdir(agent, { recursive: true });
      const args = action === "jump" ? { action, target: "ssh://lpt2818-test/target" } : { action };
      const result = await new PiIntegrationTest({
        testName: `lpt-2818-${action}-${shared ? "shared" : "tui"}`,
        artifactsDir: testArtifactsDir(import.meta.filename), cwd,
        extensions: [resolve("src/index.ts"), ...(action === "back" ? [resolve("test/fixtures/lpt-2818-remote-history.ts")] : [])],
        tools: ["teleport"], rawMode: false, isolateUserResources: false,
        environment: {
          PI_CODING_AGENT_DIR: agent, PI_STEREO_SHARED_PANE: shared ? "1" : "", HC_TERMINAL_ID: "",
          HERDR_ENV: "1", HERDR_WORKSPACE_ID: "lpt2818-workspace", HERDR_TAB_ID: "lpt2818-tab",
          HERDR_PANE_ID: "lpt2818-pane", HERDR_SESSION: "lpt2818-isolated", HERDR_SOCKET_PATH: join(root, "missing.sock"),
        },
        conversation: [
          assistantMessage([toolCall({ id: "move", name: "teleport", arguments: args })], { stopReason: "toolUse" }),
          assistantMessage([text("Done.")]),
        ],
        timeoutMs: 40_000,
      }).run("Move to the remote location.");
      return { result, agent, cwd };
    }

    const shared = await run(true);
    expect(getToolExecution(shared.result, "move").isError).toBe(true);
    expect(getToolResultText(shared.result, "move")).toContain("Switch this pane to TUI to move it to another machine.");
    expect(shared.result.state?.cwd).toBe(shared.cwd);
    const stateDir = join(shared.agent, "teleport");
    const sessions = await readdir(stateDir);
    expect(sessions).toHaveLength(1);
    const files = await readdir(join(stateDir, sessions[0]!));
    expect(files).not.toContain("bridges");
    expect(files).not.toContain("return-requests");
    const state = JSON.parse(await readFile(join(stateDir, sessions[0]!, "state.json"), "utf8"));
    expect(state.pendingRemote).toBeUndefined();
    expect(state.history).toHaveLength(action === "back" ? 1 : 0);

    // Synthetic Herdr IDs lead to a disconnected private socket: the unmarked Pi can queue a
    // move but cannot contact or stage anything on the user's actual Core or a remote machine.
    const tui = await run(false);
    expect(getToolExecution(tui.result, "move").isError).toBe(false);
  }, 100_000);
}
