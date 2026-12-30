import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { afterEach, expect, test } from "vitest";

const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))));

test("Pi starts without an extension error in a core terminal that no Herdr App window shows", async () => {
  await mkdir(resolve(".tmp"), { recursive: true });
  const root = await mkdtemp(resolve(".tmp/core-terminal-"));
  roots.push(root);
  // An agent host such as Circus runs Pi in RPC mode and shows each extension_error to the user.
  const output = execFileSync(process.execPath, [resolve("node_modules/@earendil-works/pi-coding-agent/dist/cli.js"), "--mode", "rpc", "--no-extensions", "--extension", resolve("src/index.ts")], {
    cwd: root, encoding: "utf8", timeout: 40_000, input: `${JSON.stringify({ type: "get_state", id: "started" })}\n`,
    env: { ...process.env, PI_CODING_AGENT_DIR: join(root, "agent"), PI_OFFLINE: "1", HC_TERMINAL_ID: process.env.HC_TERMINAL_ID || "t1" },
  });
  const events = output.split("\n").filter(Boolean).map((line) => JSON.parse(line) as { type: string; id?: string });
  expect(events).toContainEqual(expect.objectContaining({ type: "response", id: "started", success: true }));
  expect(events.filter((event) => event.type === "extension_error")).toEqual([]);
}, 60_000);
