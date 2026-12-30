import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { preflightArguments, preflightSession } from "./readiness.ts";

describe("preflight arguments", () => {
  test("keep runtime flags and drop session selection, mode and prompts", () => {
    expect(preflightArguments([
      "--approve", "--extension", "./ext.ts", "--model", "fake/model", "--session", "/s.jsonl", "--mode", "json",
      "-c", "--name", "Fix login", "--thinking", "high", "--custom-flag", "value", "Do the task", "@notes.md",
    ])).toEqual(["--approve", "--extension", "./ext.ts", "--model", "fake/model", "--thinking", "high", "--custom-flag", "value"]);
  });

  test("resolve relative resource arguments against the original launch directory", () => {
    expect(preflightArguments(["-e", "./ext.ts", "--skill", "./skill", "--theme", "builtin:dark"], "/launch"))
      .toEqual(["-e", "/launch/ext.ts", "--skill", "/launch/skill", "--theme", "builtin:dark"]);
  });
  test("drop a print prompt and everything after --", () => {
    expect(preflightArguments(["--no-extensions", "-e", "a.ts", "-p", "hello", "--", "--model", "x"])).toEqual(["--no-extensions", "-e", "a.ts"]);
  });
});

describe("destination check", () => {
  let dir: string;
  let receipt: string;
  beforeEach(() => {
    vi.resetAllMocks();
    mkdirSync(resolve(".tmp"), { recursive: true });
    dir = mkdtempSync(resolve(".tmp/readiness-"));
    receipt = join(dir, "ready.json");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  test("preflight starts in the destination directory", async () => {
    const script = join(dir, "cwd-probe.cjs");
    writeFileSync(script, `
      const { writeFileSync } = require("node:fs");
      process.stdin.once("data", () => {
        writeFileSync(process.env.PI_TELEPORT_PREFLIGHT, JSON.stringify({ ok: true }));
        writeFileSync(${JSON.stringify(join(dir, "cwd"))}, process.cwd());
        process.stdout.write(JSON.stringify({ type: "response", id: "teleport-preflight" }) + "\\n");
      });
      process.stdin.on("end", () => process.exit(0));
    `);
    const argv = process.argv;
    try {
      process.argv = [process.execPath, script];
      await preflightSession({ target: dir, expectedModel: { provider: "test", id: "model", thinkingLevel: "off" }, sessionText: JSON.stringify({ type: "session", version: 3, id: "fixture", cwd: dir }) + "\n" });
      expect(readFileSync(join(dir, "cwd"), "utf8")).toBe(dir);
    } finally { process.argv = argv; }
  });
  test("preflight waits for its startup response without a deadline", async () => {
    const started = join(dir, "probe-started");
    const release = join(dir, "release-probe");
    const script = join(dir, "probe.cjs");
    writeFileSync(script, `
      const { existsSync, writeFileSync } = require("node:fs");
      process.stdin.once("data", () => {
        writeFileSync(process.env.PI_TELEPORT_PREFLIGHT, JSON.stringify({ ok: true }));
        writeFileSync(${JSON.stringify(started)}, "");
        const timer = setInterval(() => {
          if (!existsSync(${JSON.stringify(release)})) return;
          clearInterval(timer);
          process.stdout.write(JSON.stringify({ type: "response", id: "teleport-preflight" }) + "\\n");
        }, 10);
      });
      process.stdin.on("end", () => process.exit(0));
    `);
    const argv = process.argv;
    let outcome: Promise<void> | undefined;
    let settled = false;
    vi.useFakeTimers();
    try {
      process.argv = [process.execPath, script];
      outcome = preflightSession({ target: dir, expectedModel: { provider: "test", id: "model", thinkingLevel: "off" }, sessionText: JSON.stringify({ type: "session", version: 3, id: "fixture-session", cwd: dir }) + "\n" });
      process.argv = argv;
      outcome.then(() => { settled = true; }, () => { settled = true; });
      for (let attempt = 0; !existsSync(started) && attempt < 100; attempt++) await delay(10);
      expect(existsSync(started)).toBe(true);
      await vi.advanceTimersByTimeAsync(120_000);
      await delay(50);
      expect(settled).toBe(false);
      writeFileSync(release, "");
      await expect(outcome).resolves.toBeUndefined();
      expect(settled).toBe(true);
    } finally {
      process.argv = argv;
      writeFileSync(release, "");
      if (outcome) await outcome.catch(() => {});
      vi.useRealTimers();
    }
  });
});
