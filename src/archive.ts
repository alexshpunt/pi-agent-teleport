/**
 * The history that pi-compact moved out of a session before a compaction. It lives next to the
 * session file, so every move to a new session file has to take it along. An archive appears at the
 * destination only when it is complete. A move on this machine removes the source archive after its
 * commit; a move to another machine leaves it.
 */
import { closeSync, copyFileSync, existsSync, fsyncSync, linkSync, openSync, readSync, realpathSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { syncDirectory } from "./core.ts";

/** A piece of an archive small enough for one Teleport message, with the size of the whole file. */
export type ArchiveChunk = { size: number; data: string };
const ARCHIVE_CHUNK_BYTES = 16 * 1024 * 1024;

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
    for (let offset = 0; offset < size; offset += ARCHIVE_CHUNK_BYTES) {
      const length = Math.min(ARCHIVE_CHUNK_BYTES, size - offset);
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

export function readArchiveChunk(session: string, offset: number, limit = ARCHIVE_CHUNK_BYTES): ArchiveChunk | null {
  const source = archiveFile(session);
  const size = source === undefined ? undefined : archiveSize(source);
  if (source === undefined || size === undefined) return null;
  const file = openSync(source, "r");
  try { return { size, data: readBytes(file, offset, Math.max(0, Math.min(limit, size - offset))).toString("base64") }; }
  finally { closeSync(file); }
}

/** Append the next chunk beside a new session file; the last chunk publishes the archive. */
export function writeArchiveChunk(session: string, offset: number, chunk: ArchiveChunk): void {
  const archive = destinationArchive(session);
  const data = Buffer.from(chunk.data, "base64");
  const file = openSync(partialFile(archive), offset ? "r+" : "wx", 0o600);
  try {
    for (let written = 0; written < data.length;) written += writeSync(file, data, written, data.length - written, offset + written);
  } finally { closeSync(file); }
  if (statSync(partialFile(archive)).size !== offset + data.length) throw new Error(`The copied session archive lost a part: ${archive}`);
  if (offset + data.length === chunk.size) publish(archive);
}

/**
 * Carry an archive between machines; a session without one carries nothing. It runs before the
 * commit, so a failure here is a certain "not moved", even when the transport cannot tell.
 */
export async function carryArchive(
  read: (offset: number) => ArchiveChunk | null | Promise<ArchiveChunk | null>,
  write: (offset: number, chunk: ArchiveChunk) => unknown,
): Promise<void> {
  try {
    let offset = 0;
    let size: number | undefined;
    do {
      const chunk = await read(offset);
      if (!chunk) {
        if (size === undefined) return;
        throw new Error("The archive disappeared while it was copied.");
      }
      size ??= chunk.size;
      const length = Buffer.byteLength(chunk.data, "base64");
      const stalled = !length && offset < size;
      if (chunk.size !== size || offset + length > size || stalled) throw new Error("The archive changed while it was copied.");
      await write(offset, chunk);
      offset += length;
    } while (offset < size);
  } catch (error) {
    throw new Error(`Could not copy the session archive, so the session has not moved: ${error instanceof Error ? error.message : String(error)}`);
  }
}
