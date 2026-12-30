import { homedir } from "node:os";
import { join, posix, resolve, win32 } from "node:path";

/** Pi's own directory for settings, sessions and Teleport state. */
export function agentDirectory(): string { return process.env.PI_CODING_AGENT_DIR ?? join(process.env.HOME ?? homedir(), ".pi", "agent"); }

const machineLocation = /^ssh:\/\/([^/]+)(\/.+)$/;

/**
 * Resolve a move's destination to a folder on this machine; any other destination throws.
 * Earlier versions moved sessions between machines. The state of such a session names the machine
 * it arrived on, and its history has locations of that machine as `ssh://machine/path`.
 */
export function localTarget(value: string, cwd: string, machine?: string): string {
  if (/[\x00-\x1f\x7f]/.test(value)) throw new Error("Teleport destinations cannot contain control characters.");
  if (!value.includes("://")) return resolve(cwd, value);
  const [, host, path] = machineLocation.exec(value) ?? [];
  if (!host || host !== machine) throw new Error(`${value} is not a folder on this machine. Teleport moves sessions only between local folders. The session stays in ${cwd}.`);
  return /^\/[A-Za-z]:\//.test(path) ? win32.normalize(path.slice(1)).replaceAll("\\", "/") : posix.resolve("/", path);
}

/** Name a location as the history of a session that arrived from another machine does. */
export function qualifyLocation(path: string, machine?: string): string {
  if (!machine) return path;
  const absolute = /^[A-Za-z]:[\\/]/.test(path) ? `/${path.replaceAll("\\", "/")}` : path;
  return `ssh://${machine}${absolute}`;
}
