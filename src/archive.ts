/**
 * The history that pi-compact moved out of a session before a compaction. It lives next to the
 * session file, so every move to a new session file has to take it along. A move only copies it:
 * the source archive stays, and an archive appears at the destination only when it is complete.
 */
import { closeSync, copyFileSync, existsSync, fsyncSync, openSync, readSync, renameSync, rmSync, statSync, writeSync } from "node:fs";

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
function publish(archive: string): void {
  const file = openSync(partialFile(archive), "r+");
  try { fsyncSync(file); } finally { closeSync(file); }
  renameSync(partialFile(archive), archive);
}

/** Copy the archive of a session on this machine next to its new session file. */
export function copyArchive(sourceSession: string, destinationSession: string): void {
  const source = archiveFile(sourceSession);
  if (!source || archiveSize(source) === undefined) return;
  const archive = destinationArchive(destinationSession);
  try {
    copyFileSync(source, partialFile(archive));
    publish(archive);
  } catch (error) {
    rmSync(partialFile(archive), { force: true });
    throw new Error(`Could not copy the session archive ${source}, so the session has not moved: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Remove the session file and archive copy of a move that never started its destination. */
export function removeSessionCopy(session: string): void {
  const archive = archiveFile(session);
  if (archive) rmSync(archive, { force: true });
  rmSync(session, { force: true });
}

export function readArchiveChunk(session: string, offset: number, limit = ARCHIVE_CHUNK_BYTES): ArchiveChunk | null {
  const source = archiveFile(session);
  const size = source === undefined ? undefined : archiveSize(source);
  if (source === undefined || size === undefined) return null;
  const buffer = Buffer.alloc(Math.max(0, Math.min(limit, size - offset)));
  const file = openSync(source, "r");
  try {
    for (let read = 0; read < buffer.length;) {
      const count = readSync(file, buffer, read, buffer.length - read, offset + read);
      if (!count) throw new Error(`The session archive became shorter while it was read: ${source}`);
      read += count;
    }
  } finally { closeSync(file); }
  return { size, data: buffer.toString("base64") };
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
