import { hostname } from "node:os";
import { win32 } from "node:path";
import { pathToFileURL } from "node:url";

/**
 * The OSC 7 sequence that tells the terminal which folder the session is in:
 * `ESC ] 7 ; file://<host>/<path> ESC \`. The folder of the Pi process
 * alone does not follow a session in every terminal, and is invisible to them on Windows.
 */
export function folderReport(cwd: string, options: { host?: string; windows?: boolean } = {}): string {
  const windows = options.windows ?? process.platform === "win32";
  const url = pathToFileURL(cwd, { windows });
  // Use the original path to detect UNC: file URLs normalize localhost away.
  // The authority names the reporting machine, not the share server, so an SSH
  // report remains distinguishable from a local UNC folder.
  const unc = windows && /^[\\/]{2}[^\\/]/.test(cwd);
  const normalized = unc ? win32.normalize(cwd) : "";
  const uncPath = /[\\/]$/.test(cwd) ? normalized : normalized.replace(/\\$/, "");
  const path = unc ? `/${encodeURIComponent(uncPath)}` : url.pathname;
  return `\x1b]7;file://${encodeURIComponent(options.host ?? hostname())}${path}\x1b\\`;
}

/** An empty OSC 7: the session no longer reports a folder. */
export const clearedFolderReport = "\x1b]7;\x1b\\";

/** Writes a report to the terminal, only from the interactive TUI on a real terminal. */
export function writeFolderReport(mode: string, sequence: string, output: NodeJS.WriteStream = process.stdout): void {
  if (mode === "tui" && output.isTTY) output.write(sequence);
}
