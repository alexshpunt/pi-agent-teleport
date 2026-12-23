import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { copyArchive, readArchiveChunk, removeSessionCopy, writeArchiveChunk } from "./archive.ts";

vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  return { ...actual, copyFileSync: vi.fn(actual.copyFileSync) };
});
let root: string;
let source: string;
let destination: string;
beforeEach(() => {
  root = fs.mkdtempSync(join(tmpdir(), "teleport-archive-unit-"));
  source = join(root, "source.jsonl");
  destination = join(root, "destination.jsonl");
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

test("a session without an archive gets none", () => {
  copyArchive(source, destination);
  expect(readArchiveChunk(source, 0)).toBeNull();
  expect(fs.readdirSync(root)).toEqual([]);
});

test("a copy that stops halfway leaves nothing that reads as an archive", () => {
  fs.writeFileSync(join(root, "source.archive.jsonl"), "one\ntwo\n");
  vi.mocked(fs.copyFileSync).mockImplementationOnce((_from, to) => { fs.writeFileSync(to, "one\n"); throw new Error("disk full"); });
  expect(() => copyArchive(source, destination)).toThrow("disk full");
  expect(fs.readdirSync(root)).toEqual(["source.archive.jsonl"]);
});

test("a transferred archive appears only with its last chunk", () => {
  fs.writeFileSync(join(root, "source.archive.jsonl"), "one\ntwo\n");
  writeArchiveChunk(destination, 0, readArchiveChunk(source, 0, 5)!);
  expect(fs.existsSync(join(root, "destination.archive.jsonl"))).toBe(false);
  writeArchiveChunk(destination, 5, readArchiveChunk(source, 5, 5)!);
  expect(fs.readFileSync(join(root, "destination.archive.jsonl"), "utf8")).toBe("one\ntwo\n");
});

test("an archive that is already at the destination is never overwritten", () => {
  fs.writeFileSync(join(root, "source.archive.jsonl"), "new\n");
  fs.writeFileSync(join(root, "destination.archive.jsonl"), "kept\n");
  expect(() => copyArchive(source, destination)).toThrow();
  expect(() => writeArchiveChunk(destination, 0, readArchiveChunk(source, 0)!)).toThrow();
  expect(fs.readFileSync(join(root, "destination.archive.jsonl"), "utf8")).toBe("kept\n");
});

test("removing the copy of a move that never started keeps the source history", () => {
  fs.writeFileSync(source, "{}\n");
  fs.writeFileSync(join(root, "source.archive.jsonl"), "old\n");
  fs.writeFileSync(destination, "{}\n");
  copyArchive(source, destination);
  removeSessionCopy(destination);
  expect(fs.readdirSync(root).sort()).toEqual(["source.archive.jsonl", "source.jsonl"]);
});
