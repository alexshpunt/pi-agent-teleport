/**
 * The history that pi-compact moved out of a session before a compaction. It lives next to the
 * session file, so every move to a new session file has to take it along. An archive appears at the
 * destination only when it is complete. A move removes the source archive after its commit.
 */
import { closeSync, copyFileSync, existsSync, fsyncSync, linkSync, openSync, readSync, realpathSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { syncDirectory } from "./core.ts";

/** How much of two archives is in memory at a time while they are compared. */
const COMPARE_BLOCK_BYTES = 16 * 1024 * 1024;

function archiveFile(session: string): string | undefined {
  return session.endsWith(".jsonl") ? `${session.slice(0, -".jsonl".length)}.archive.jsonl` : undefined;
}
const partialFile = (archive: string) => `${archive}.partial`;
/** The size of a session's archive, or nothing when it has none. Any other failure is not "no archive". */
function archiveSize(archive: string): number | undefined {
  try { return statSync(archive).size; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
}
/** The destination session file is new, so an archive beside it belongs to something else. */
function destinationArchive(session: string): string {
  const archive = archiveFile(session);
  if (!archive) throw new Error(`Not a session file: ${session}`);
  if (existsSync(archive)) throw new Error(`An archive already exists at the destination and is left unchanged: ${archive}`);
  return archive;
}
function readBytes(file: number, offset: number, length: number): Buffer {
  const buffer = Buffer.alloc(length);
  for (let read = 0; read < length;) {
    const count = readSync(file, buffer, read, length - read, offset + read);
    if (!count) throw new Error("The session archive became shorter while it was read.");
    read += count;
  }
  return buffer;
}
function publish(archive: string): void {
  const file = openSync(partialFile(archive), "r+");
  try { fsyncSync(file); } finally { closeSync(file); }
  renameSync(partialFile(archive), archive);
}

/**
 * Give the archive a second name on the same disk, which takes no space. pi-compact only appends to
 * an archive, so both names stay complete until the move commits. False when the file system cannot,
 * such as between two disks.
 */
function linkArchive(source: string, archive: string): boolean {
  try { linkSync(realpathSync(source), archive); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") throw error; return false; }
}

/** Put the archive of a session on this machine also next to its new session file. */
export function placeArchive(sourceSession: string, destinationSession: string): void {
  const source = archiveFile(sourceSession);
  if (!source || archiveSize(source) === undefined) return;
  const archive = destinationArchive(destinationSession);
  let placed = false;
  try {
    placed = linkArchive(source, archive);
    if (!placed) {
      copyFileSync(source, partialFile(archive));
      publish(archive);
      placed = true;
    }
    // The commit removes the source name, so the new name has to survive a power loss before that.
    // The folder of the destination session can be new too.
    syncDirectory(dirname(archive));
    syncDirectory(dirname(dirname(archive)));
  } catch (error) {
    rmSync(partialFile(archive), { force: true });
    if (placed) rmSync(archive, { force: true });
    throw new Error(`Could not bring the session archive ${source} along, so the session has not moved: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Whether an archive has everything that another one has: it is the same file, or it starts with the same bytes. */
function includesArchive(archive: string, other: string): boolean {
  const [whole, part] = [statSync(archive, { bigint: true }), statSync(other, { bigint: true })];
  if (whole.nlink > 1n && whole.dev === part.dev && whole.ino === part.ino) return true;
  if (whole.size < part.size) return false;
  const files = [openSync(archive, "r")];
  try {
    files.push(openSync(other, "r"));
    const size = Number(part.size);
    for (let offset = 0; offset < size; offset += COMPARE_BLOCK_BYTES) {
      const length = Math.min(COMPARE_BLOCK_BYTES, size - offset);
      const [expected, actual] = files.map((file) => readBytes(file, offset, length));
      if (!expected.equals(actual)) return false;
    }
    return true;
  } finally { for (const file of files) closeSync(file); }
}

/**
 * Remove the source of a committed move on this machine. The session file goes first, so a source
 * session never stands without its history. An archive that another Pi changed since it was copied stays.
 */
export function removeMovedSession(sourceSession: string, destinationSession: string): void {
  rmSync(sourceSession, { force: true });
  const source = archiveFile(sourceSession);
  if (!source || archiveSize(source) === undefined) return;
  const archive = archiveFile(destinationSession);
  if (!archive || !includesArchive(archive, source)) throw new Error(`The old session archive has entries that the moved one does not have, so it is kept: ${source}`);
  rmSync(source);
}

/** Remove the session file and archive of a move that never started its destination. */
export function removeSessionCopy(session: string): void {
  const archive = archiveFile(session);
  if (archive) rmSync(archive, { force: true });
  rmSync(session, { force: true });
}
