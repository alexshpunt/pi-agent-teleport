import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { afterEach, expect, test } from "vitest";
import { assistantMessage, getToolExecution, getToolResultText, PiIntegrationTest, testArtifactsDir, text, toolCall } from "pi-coding-agent-test";

const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))));

/** Pi keeps a folder's sessions in a directory named after it; this is that directory's name. */
function sessionDirectoryName(folder: string): string {
  return `--${folder.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
}

async function fixture() {
  await mkdir(resolve(".tmp"), { recursive: true });
  const root = await mkdtemp(resolve(".tmp/fresh-folder-"));
  roots.push(root);
  const source = join(root, "source"), target = join(root, "target"), agent = join(root, "agent");
  await Promise.all([source, target, agent].map((dir) => mkdir(dir)));
  return { root, source, target, agent };
}

const pwd = (id: string) => assistantMessage([toolCall({ id, name: "bash", arguments: { command: "pwd" } })], { stopReason: "toolUse" });
const jump = (target: string) => assistantMessage([toolCall({ id: "jump", name: "teleport", arguments: { action: "jump", target } })], { stopReason: "toolUse" });

function run(name: string, input: { source: string; agent: string }, conversation: ReturnType<typeof assistantMessage>[]) {
  return new PiIntegrationTest({
    testName: name, artifactsDir: testArtifactsDir(import.meta.filename), cwd: input.source,
    extensions: [resolve("src/index.ts")], tools: ["teleport", "bash"], rawMode: false,
    environment: { PI_CODING_AGENT_DIR: input.agent, HC_TERMINAL_ID: "", HERDR_ENV: "", HERDR_PANE_ID: "", HERDR_TAB_ID: "", HERDR_WORKSPACE_ID: "" },
    conversation, timeoutMs: 40_000,
  }).run("Move to the new folder and continue.");
}

// A move and a return must use this process's own session directory, as in the queued-move test.
async function withOwnRunner<T>(body: () => Promise<T>): Promise<T> {
  const sharedRunner = process.env.PI_INTEGRATION_TEST_RUNNER;
  delete process.env.PI_INTEGRATION_TEST_RUNNER;
  try { return await body(); }
  finally { if (sharedRunner !== undefined) process.env.PI_INTEGRATION_TEST_RUNNER = sharedRunner; }
}

test("a jump into a worktree that create just made continues the session there", () => withOwnRunner(async () => {
  const { source, agent, root } = await fixture();
  const git = (...args: string[]) => execFileSync("git", args, { cwd: source, stdio: "ignore" });
  git("init", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  await writeFile(join(source, "README"), "fixture\n");
  git("add", ".");
  git("commit", "-m", "initial");
  const target = join(root, "worktree");
  const result = await run("teleport-fresh-folder", { source, agent }, [
    assistantMessage([toolCall({ id: "create", name: "teleport", arguments: { action: "create", branch: "fresh", path: target } })], { stopReason: "toolUse" }),
    jump(target),
    pwd("after"),
    assistantMessage([text("Done")]),
  ]);
  expect(getToolExecution(result, "create").isError).toBe(false);
  expect(JSON.stringify(result.providerRequests[2]?.messages)).not.toContain("Teleport failed");
  expect(getToolExecution(result, "after").isError).toBe(false);
  expect(getToolResultText(result, "after")).toContain(target);
  expect(result.state?.cwd).toBe(target);
}), 60_000);

test("a jump whose session file cannot be created fails with the cause and leaves the agent in its folder", () => withOwnRunner(async () => {
  const { source, target, agent } = await fixture();
  // A regular file where the target's session directory belongs makes it impossible to create.
  await mkdir(join(agent, "sessions"), { recursive: true });
  await writeFile(join(agent, "sessions", sessionDirectoryName(target)), "not a directory");
  const result = await run("teleport-session-file-failure", { source, agent }, [
    jump(target),
    pwd("after"),
    assistantMessage([text("Done")]),
  ]);
  const failure = JSON.stringify(result.providerRequests[1]?.messages);
  expect(failure).toContain("Teleport failed:");
  expect(failure).toContain(sessionDirectoryName(target));
  expect(failure).toContain("Continue the original task from the current location.");
  expect(getToolResultText(result, "after")).toContain(source);
  expect(result.state?.cwd).toBe(source);
}), 60_000);
