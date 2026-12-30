import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, appendFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, test } from "vitest";

const source = join(dirname(import.meta.filename), "..");
const cli = join(source, "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

/** A real RPC Pi with Teleport, whose local model moves when the prompt says so. */
function startPi(onSwitch?: "cancel" | "kill", resume?: { root: string; session: string }) {
  const root = resume?.root ?? realpathSync(mkdtempSync(join(tmpdir(), "teleport-archive-")));
  if (!resume) cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const agent = join(root, "agent");
  const here = join(root, "here");
  const there = join(root, "there");
  for (const path of [agent, here, there]) mkdirSync(path, { recursive: true });
  writeFileSync(join(agent, "settings.json"), JSON.stringify({
    extensions: [join(source, "src/index.ts"), join(source, "test/fixtures/scripted-mover.ts")],
    defaultProvider: "mover", defaultModel: "mover", quietStartup: true,
  }));
  const env: NodeJS.ProcessEnv = { ...process.env, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1", MOVER_ON_SWITCH: onSwitch };
  for (const key of Object.keys(env)) if (key.startsWith("HC_") || key.startsWith("HERDR_") || key.startsWith("PI_TELEPORT_")) delete env[key];
  const child = spawn(process.execPath, [cli, "--mode", "rpc", "--approve", ...(resume ? ["--session", resume.session] : [])], { cwd: here, env, stdio: ["pipe", "pipe", "pipe"] });
  cleanups.push(async () => { if (child.exitCode === null && child.signalCode === null) { child.kill(); await new Promise((resolve) => child.once("exit", resolve)); } });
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
  const archives = () => readdirSync(join(agent, "sessions"), { recursive: true }).map(String).filter((name) => name.endsWith(".archive.jsonl")).map((name) => join(agent, "sessions", name));
  /** The disk space of all archives; two names of one file count once. */
  const archiveSpace = () => [...new Map(archives().map((file) => statSync(file)).map((stat) => [stat.ino, stat.blocks * 512])).values()].reduce((sum, bytes) => sum + bytes, 0);
  const killed = () => until(() => child.signalCode === "SIGKILL", "the interrupted move");
  return { root, here, there, turn, prompt, killed, sessions, sessionIn, archives, archiveSpace };
}
const archiveOf = (session: string) => session.replace(/\.jsonl$/, ".archive.jsonl");
const line = (text: string) => `${JSON.stringify({ type: "custom", customType: "history", id: text, data: text })}\n`;

const history = line("h".repeat(1024)).repeat(8_000);

test("a session moved there and back keeps one complete archive and takes no more disk space", async () => {
  const pi = startPi();
  await pi.turn("hello", 1);
  const original = pi.sessionIn(pi.here)!;
  writeFileSync(archiveOf(original), history);
  const space = pi.archiveSpace();

  await pi.turn(`jump ${pi.there}`, 2);
  const moved = pi.sessionIn(pi.there)!;
  expect(pi.archives()).toEqual([archiveOf(moved)]);
  expect(readFileSync(archiveOf(moved), "utf8") === history).toBe(true);
  expect(pi.archiveSpace()).toBe(space);

  // A compaction at the destination grows its archive.
  appendFileSync(archiveOf(moved), line("compacted-there"));
  await pi.turn("back", 2);
  const returned = pi.sessionIn(pi.here)!;
  expect(pi.sessions()).toEqual([returned]);
  expect(pi.archives()).toEqual([archiveOf(returned)]);
  expect(readFileSync(archiveOf(returned), "utf8") === history + line("compacted-there")).toBe(true);
  expect(pi.archiveSpace() - space).toBeLessThan(64 * 1024);
}, 90_000);

test("a move that is refused halfway leaves the session and its archive as they were", async () => {
  const pi = startPi("cancel");
  await pi.turn("hello", 1);
  const original = pi.sessionIn(pi.here)!;
  writeFileSync(archiveOf(original), history);

  await pi.turn(`jump ${pi.there}`, 2);
  expect(pi.sessions()).toEqual([original]);
  expect(pi.archives()).toEqual([archiveOf(original)]);
  expect(readFileSync(archiveOf(original), "utf8") === history).toBe(true);
}, 90_000);

test("a move that is killed halfway keeps the source complete, and the session can move again", async () => {
  const pi = startPi("kill");
  await pi.turn("hello", 1);
  const original = pi.sessionIn(pi.here)!;
  writeFileSync(archiveOf(original), history);
  const space = pi.archiveSpace();

  pi.prompt(`jump ${pi.there}`);
  await pi.killed();
  const interrupted = pi.sessionIn(pi.there)!;
  expect(readFileSync(archiveOf(original), "utf8") === history).toBe(true);
  expect(pi.archiveSpace()).toBe(space);

  const resumed = startPi(undefined, { root: pi.root, session: original });
  await resumed.turn(`jump ${pi.there}`, 2);
  const moved = resumed.sessions().filter((file) => file !== interrupted);
  expect(moved).toHaveLength(1);
  expect(moved).not.toEqual([original]);
  expect(readFileSync(archiveOf(moved[0]), "utf8") === history).toBe(true);
  expect(resumed.archives()).not.toContain(archiveOf(original));
}, 90_000);

test("a move whose archive cannot be copied leaves the session where it was", async () => {
  const pi = startPi();
  await pi.turn("hello", 1);
  const original = pi.sessionIn(pi.here)!;
  mkdirSync(archiveOf(original));

  await pi.turn(`jump ${pi.there}`, 2);
  expect(pi.sessions()).toEqual([original]);
}, 90_000);
