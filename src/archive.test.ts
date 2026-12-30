import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { placeArchive, readArchiveChunk, removeMovedSession, removeSessionCopy, writeArchiveChunk } from "./archive.ts";

vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  return { ...actual, copyFileSync: vi.fn(actual.copyFileSync), linkSync: vi.fn(actual.linkSync) };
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
  placeArchive(source, destination);
  expect(readArchiveChunk(source, 0)).toBeNull();
  expect(fs.readdirSync(root)).toEqual([]);
});

test("a copy that stops halfway leaves nothing that reads as an archive", () => {
  fs.writeFileSync(join(root, "source.archive.jsonl"), "one\ntwo\n");
  vi.mocked(fs.linkSync).mockImplementationOnce(() => { throw Object.assign(new Error("other disk"), { code: "EXDEV" }); });
  vi.mocked(fs.copyFileSync).mockImplementationOnce((_from, to) => { fs.writeFileSync(to, "one\n"); throw new Error("disk full"); });
  expect(() => placeArchive(source, destination)).toThrow("disk full");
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
  expect(() => placeArchive(source, destination)).toThrow();
  expect(() => writeArchiveChunk(destination, 0, readArchiveChunk(source, 0)!)).toThrow();
  expect(fs.readFileSync(join(root, "destination.archive.jsonl"), "utf8")).toBe("kept\n");
});

test("removing the copy of a move that never started keeps the source history", () => {
  fs.writeFileSync(source, "{}\n");
  fs.writeFileSync(join(root, "source.archive.jsonl"), "old\n");
  fs.writeFileSync(destination, "{}\n");
  placeArchive(source, destination);
  removeSessionCopy(destination);
  expect(fs.readdirSync(root).sort()).toEqual(["source.archive.jsonl", "source.jsonl"]);
});

test("on one disk a move needs no second copy and leaves only the moved session", () => {
  fs.writeFileSync(source, "{}\n");
  fs.writeFileSync(join(root, "source.archive.jsonl"), "old\n");
  fs.writeFileSync(destination, "{}\n");
  placeArchive(source, destination);
  expect(fs.statSync(join(root, "destination.archive.jsonl")).ino).toBe(fs.statSync(join(root, "source.archive.jsonl")).ino);
  // Another Pi can still compact the old session before the move commits.
  fs.appendFileSync(join(root, "source.archive.jsonl"), "late\n");
  removeMovedSession(source, destination);
  expect(fs.readdirSync(root).sort()).toEqual(["destination.archive.jsonl", "destination.jsonl"]);
  expect(fs.readFileSync(join(root, "destination.archive.jsonl"), "utf8")).toBe("old\nlate\n");
  // A broker can replay a committed move.
  removeMovedSession(source, destination);
  // A Pi that still has the old session open starts its own archive and does not write into the moved one.
  fs.appendFileSync(join(root, "source.archive.jsonl"), "other\n");
  expect(fs.readFileSync(join(root, "destination.archive.jsonl"), "utf8")).toBe("old\nlate\n");
});

test("an old archive stays when the moved session has no archive or a different one", () => {
  fs.writeFileSync(join(root, "source.archive.jsonl"), "old\n");
  expect(() => removeMovedSession(source, destination)).toThrow();
  fs.writeFileSync(join(root, "destination.archive.jsonl"), "new\nlonger\n");
  expect(() => removeMovedSession(source, destination)).toThrow();
  expect(fs.readFileSync(join(root, "source.archive.jsonl"), "utf8")).toBe("old\n");
});

const otherDisk = "/dev/shm";
const hasOtherDisk = fs.existsSync(otherDisk) && fs.statSync(otherDisk).dev !== fs.statSync(tmpdir()).dev;
test.skipIf(!hasOtherDisk)("between two disks the source archive goes only when the copy has all of it", () => {
  const other = fs.mkdtempSync(join(otherDisk, "teleport-archive-unit-"));
  try {
    // Larger than one comparison piece.
    const history = `${"h".repeat(1023)}\n`.repeat(20_000);
    fs.writeFileSync(join(root, "source.archive.jsonl"), history);
    const moved = join(other, "moved.jsonl");
    placeArchive(source, moved);
    fs.appendFileSync(join(root, "source.archive.jsonl"), "late\n");
    expect(() => removeMovedSession(source, moved)).toThrow();
    expect(fs.readFileSync(join(root, "source.archive.jsonl"), "utf8") === `${history}late\n`).toBe(true);

    const again = join(other, "again.jsonl");
    placeArchive(source, again);
    fs.appendFileSync(join(other, "again.archive.jsonl"), "compacted there\n");
    removeMovedSession(source, again);
    expect(fs.readdirSync(root)).toEqual([]);
    expect(fs.readFileSync(join(other, "again.archive.jsonl"), "utf8") === `${history}late\ncompacted there\n`).toBe(true);
  } finally { fs.rmSync(other, { recursive: true, force: true }); }
});
