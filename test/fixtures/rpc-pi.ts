import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach } from "vitest";

const source = join(dirname(import.meta.filename), "..", "..");
const cli = join(source, "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

/** A real RPC Pi with Teleport, whose local model moves when the prompt says so. */
export function startPi(onSwitch?: "cancel" | "kill", resume?: { root: string; session: string }) {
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
  for (const key of Object.keys(env)) if (key.startsWith("PI_TELEPORT_")) delete env[key];
  const child = spawn(process.execPath, [cli, "--mode", "rpc", "--approve", ...(resume ? ["--session", resume.session] : [])], { cwd: here, env, stdio: ["pipe", "pipe", "pipe"] });
  const stop = async () => { if (child.exitCode === null && child.signalCode === null) { child.kill(); await new Promise((resolve) => child.once("exit", resolve)); } };
  cleanups.push(stop);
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
  const extensionErrors = () => output.split("\n").filter((line) => line.includes('"type":"extension_error"'));
  const killed = () => until(() => child.signalCode === "SIGKILL", "the interrupted move");
  return { root, here, there, stop, turn, prompt, killed, sessions, sessionIn, archives, archiveSpace, extensionErrors };
}
