import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, appendFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, test } from "vitest";

const source = join(dirname(import.meta.filename), "..");
const cli = join(source, "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

/** A real RPC Pi with Teleport, whose local model moves when the prompt says so. */
function startPi() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "teleport-archive-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const agent = join(root, "agent");
  const here = join(root, "here");
  const there = join(root, "there");
  for (const path of [agent, here, there]) mkdirSync(path);
  writeFileSync(join(agent, "settings.json"), JSON.stringify({
    extensions: [join(source, "src/index.ts"), join(source, "test/fixtures/scripted-mover.ts")],
    defaultProvider: "mover", defaultModel: "mover", quietStartup: true,
  }));
  const env: NodeJS.ProcessEnv = { ...process.env, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1" };
  for (const key of Object.keys(env)) if (key.startsWith("HC_") || key.startsWith("HERDR_") || key.startsWith("PI_TELEPORT_")) delete env[key];
  const child = spawn(process.execPath, [cli, "--mode", "rpc", "--approve"], { cwd: here, env, stdio: ["pipe", "pipe", "pipe"] });
  cleanups.push(async () => { if (child.exitCode === null) { child.kill(); await new Promise((resolve) => child.once("exit", resolve)); } });
  let output = "";
  let settled = 0;
  let buffer = "";
  child.stdout.setEncoding("utf8").on("data", (part: string) => {
    output += part;
    const lines = (buffer + part).split("\n");
    buffer = lines.pop()!;
    settled += lines.filter((line) => line.includes('"type":"agent_settled"')).length;
  });
  child.stderr.on("data", (part) => { output += part; });
  const sessions = () => readdirSync(join(agent, "sessions"), { recursive: true }).map(String).filter((name) => name.endsWith(".jsonl") && !name.endsWith(".archive.jsonl")).map((name) => join(agent, "sessions", name));
  async function until(condition: () => boolean, label: string) {
    const deadline = Date.now() + 30_000;
    while (!condition()) {
      if (Date.now() >= deadline || child.exitCode !== null) throw new Error(`${label}: ${output.slice(-4000)}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  const prompt = (message: string) => child.stdin.write(`${JSON.stringify({ type: "prompt", message })}\n`);
  /** A move settles twice: the source turn that asked for it, then the continuation. */
  async function turn(message: string, turns: number) {
    const before = settled;
    prompt(message);
    await until(() => settled >= before + turns, message);
  }
  /** The one session file of the live conversation in a folder. */
  const sessionIn = (folder: string) => sessions().find((file) => JSON.parse(readFileSync(file, "utf8").split("\n")[0]).cwd === folder);
  return { here, there, turn, sessions, sessionIn };
}
const archiveOf = (session: string) => session.replace(/\.jsonl$/, ".archive.jsonl");
const line = (text: string) => `${JSON.stringify({ type: "custom", customType: "history", id: text, data: text })}\n`;

test("a session moved there and back keeps its compacted history at each place", async () => {
  const pi = startPi();
  await pi.turn("hello", 1);
  const original = pi.sessionIn(pi.here)!;
  writeFileSync(archiveOf(original), line("before-the-move"));

  await pi.turn(`jump ${pi.there}`, 2);
  const moved = pi.sessionIn(pi.there)!;
  expect(readFileSync(archiveOf(moved), "utf8")).toBe(line("before-the-move"));

  // A compaction at the destination grows its archive.
  appendFileSync(archiveOf(moved), line("compacted-there"));
  await pi.turn("back", 2);
  const returned = pi.sessions().find((file) => file !== original && file !== moved && JSON.parse(readFileSync(file, "utf8").split("\n")[0]).cwd === pi.here)!;
  expect(readFileSync(archiveOf(returned), "utf8")).toBe(line("before-the-move") + line("compacted-there"));
  // The archives left behind are untouched.
  expect(readFileSync(archiveOf(original), "utf8")).toBe(line("before-the-move"));
}, 90_000);

test("a move whose archive cannot be copied leaves the session where it was", async () => {
  const pi = startPi();
  await pi.turn("hello", 1);
  const original = pi.sessionIn(pi.here)!;
  mkdirSync(archiveOf(original));

  await pi.turn(`jump ${pi.there}`, 2);
  expect(pi.sessions()).toEqual([original]);
}, 90_000);
