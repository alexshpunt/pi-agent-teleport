import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { qualifyLocation } from "./location.ts";

export const STATE_VERSION = 1 as const;
export type Location = { cwd: string; sessionFile: string };
export type HistoryEntry = { from: string; to: string; at: number; status: "completed" | "reconciled" };
export type Resource = { id: string; owner: "pi-agent-teleport"; kind: "git-worktree"; repo: string; path: string; branch: string; createdAt: number; machine?: string };
export type Transition = { id: string; phase: "prepared" | "destination-started"; from: string; to: string; sourceSession: string; destinationSession: string; startedAt: number };
/** `machine` names this machine in a session that an earlier version moved here from another one. */
export type TeleportState = { version: 1; active?: Location; history: HistoryEntry[]; resources: Record<string, Resource>; transition?: Transition; machine?: string };
/** Records of earlier versions for moves between machines and through a broker. Nothing can finish them now. */
type RetiredState = { returnRoute?: unknown; pendingRemote?: unknown; transition?: Transition & { broker?: unknown } };

const emptyState = (): TeleportState => ({ version: STATE_VERSION, history: [], resources: {} });
const stateFile = (dir: string) => join(dir, "state.json");

/** Make a new or renamed entry of a directory survive a power loss. */
export function syncDirectory(path: string): void {
  // Windows supports flushing file contents, but Node cannot open directories for fsync there.
  if (process.platform === "win32") return;
  const fd = openSync(path, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

/** Read Teleport's versioned durable state. Unknown versions are rejected. */
export function readState(dir: string): TeleportState {
  if (!existsSync(stateFile(dir))) return emptyState();
  const { returnRoute: _route, pendingRemote: _pending, ...value } = JSON.parse(readFileSync(stateFile(dir), "utf8")) as TeleportState & RetiredState;
  if (value.version !== STATE_VERSION) throw new Error(`Unsupported Teleport state version: ${String(value.version)}`);
  if (value.transition?.broker) delete value.transition;
  return value;
}

/** Atomically persist Teleport state. */
export function writeState(dir: string, state: TeleportState): void {
  mkdirSync(dir, { recursive: true });
  const temporary = `${stateFile(dir)}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, stateFile(dir));
}

/** Repair interrupted transitions using only files that can be observed safely. */
export function reconcileState(dir: string): TeleportState {
  const state = readState(dir);
  if (state.transition) {
    const t = state.transition;
    const destinationExists = existsSync(t.destinationSession);
    const sourceExists = existsSync(t.sourceSession);
    state.active = t.phase === "destination-started" && destinationExists
      ? { cwd: t.to, sessionFile: t.destinationSession }
      : sourceExists
        ? { cwd: t.from, sessionFile: t.sourceSession }
        : destinationExists
          ? { cwd: t.to, sessionFile: t.destinationSession }
          : undefined;
    state.history.push({ from: qualifyLocation(t.from, state.machine), to: qualifyLocation(state.active?.cwd ?? t.to, state.machine), at: Date.now(), status: "reconciled" });
    delete state.transition;
  }
  if (state.active && !state.active.cwd.startsWith("ssh://") && !existsSync(state.active.sessionFile)) delete state.active;
  for (const [id, resource] of Object.entries(state.resources)) if (resource.machine === state.machine && !existsSync(resource.path)) delete state.resources[id];
  writeState(dir, state);
  return state;
}

/** Windows can open WSL files, but their Git metadata belongs to Linux Git. */
function wslPath(path: string): { root: string; distro: string; path: string } | undefined {
  if (process.platform !== "win32") return;
  const match = /^(\\\\(?:wsl\.localhost|wsl\$)\\([^\\]+))(\\.*)?$/i.exec(path.replaceAll("/", "\\"));
  if (match) return { root: match[1], distro: match[2], path: match[3]?.replaceAll("\\", "/") || "/" };
}
function wsl(distro: string, args: string[]): string {
  return execFileSync("wsl.exe", ["--distribution", distro, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}
function git(cwd: string, args: string[]): string {
  const linux = wslPath(cwd);
  return linux
    ? wsl(linux.distro, ["--cd", linux.path, "--exec", "git", ...args])
    : execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}
/** Convert only filesystem arguments, never refs or other Git arguments. */
function gitInputPath(cwd: string, path: string): string {
  const linux = wslPath(cwd);
  if (!linux) return path;
  const target = wslPath(path);
  if (!target) return wsl(linux.distro, ["--exec", "wslpath", "-u", path]);
  if (target.distro.toLowerCase() !== linux.distro.toLowerCase()) throw new Error("A worktree must use the source WSL distribution.");
  return target.path;
}
function gitOutputPath(cwd: string, path: string): string {
  const linux = wslPath(cwd);
  return linux && path.startsWith("/") ? join(linux.root, path) : resolve(cwd, path);
}
function canonical(path: string): string { return existsSync(path) ? realpathSync(path) : resolve(path); }
/** Create a linked checkout with Git and record its ownership independently of UI. */
export function createManagedWorktree(input: { repo: string; branch: string; base?: string; path?: string; stateDir: string }): Resource {
  const repo = canonical(input.repo);
  git(repo, ["rev-parse", "--show-toplevel"]);
  git(repo, ["check-ref-format", "--branch", input.branch]);
  if (git(repo, ["branch", "--list", input.branch])) throw new Error(`Branch already exists: ${input.branch}`);
  const id = randomUUID();
  const path = input.path ? resolve(repo, input.path) : join(dirname(repo), `${basename(repo)}-${input.branch.replace(/[^A-Za-z0-9._-]/g, "-")}`);
  if (existsSync(path)) throw new Error(`Worktree path already exists: ${path}`);
  const resource: Resource = { id, owner: "pi-agent-teleport", kind: "git-worktree", repo, path, branch: input.branch, createdAt: Date.now() };
  const state = readState(input.stateDir);
  if (state.machine) resource.machine = state.machine;
  state.resources[id] = resource;
  writeState(input.stateDir, state);
  try { git(repo, ["worktree", "add", "-b", input.branch, gitInputPath(repo, path), input.base ?? "HEAD"]); }
  catch (error) { delete state.resources[id]; writeState(input.stateDir, state); throw error; }
  return resource;
}

/** Remove a clean Teleport-owned worktree. Foreign, dirty, and mismatched paths are refused. */
export function removeManagedWorktree(input: { repo: string; id: string; stateDir: string }): Resource {
  const state = readState(input.stateDir);
  const resource = state.resources[input.id];
  if (!resource || resource.owner !== "pi-agent-teleport") throw new Error(`Resource ${input.id} is not owned by Teleport.`);
  if (resource.machine !== state.machine) throw new Error(`${qualifyLocation(resource.path, resource.machine)} is a worktree of ${resource.machine ? "another machine" : "the machine where this session began"}, not of this one. Remove it there with git worktree remove.`);
  if (canonical(input.repo) !== resource.repo) throw new Error("The owning repository does not match.");
  if (!existsSync(resource.path)) {
    delete state.resources[input.id];
    writeState(input.stateDir, state);
    return resource;
  }
  const common = canonical(gitOutputPath(resource.path, git(resource.path, ["rev-parse", "--git-common-dir"])));
  const expected = canonical(gitOutputPath(resource.repo, git(resource.repo, ["rev-parse", "--git-common-dir"])));
  if (common !== expected) throw new Error("The worktree no longer belongs to the recorded repository.");
  if (git(resource.path, ["status", "--porcelain"])) throw new Error("Refusing to remove a dirty managed worktree.");
  git(resource.repo, ["worktree", "remove", gitInputPath(resource.repo, resource.path)]);
  try { git(resource.repo, ["branch", "-d", resource.branch]); } catch { /* Preserve unmerged branches. */ }
  delete state.resources[input.id];
  writeState(input.stateDir, state);
  return resource;
}
