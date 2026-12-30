import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { expect, test } from "vitest";
import { startPi } from "./fixtures/rpc-pi.ts";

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
