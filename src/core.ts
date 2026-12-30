import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { assertHerdrContext, herdrLocation, isHerdrShell, runHerdr, sameHerdrConnection, type HerdrContext, type HerdrLocation } from "./herdr.ts";
import type { ReturnRoute } from "./remote.ts";
import { appSpaces } from "./app.ts";

export const STATE_VERSION = 1 as const;
export type Location = { cwd: string; sessionFile: string; herdr?: HerdrLocation };
export type HistoryEntry = { from: string; to: string; at: number; status: "completed" | "reconciled"; fromHerdr?: HerdrLocation; toHerdr?: HerdrLocation };
export type Resource = { id: string; owner: "pi-agent-teleport"; kind: "git-worktree"; repo: string; path: string; branch: string; createdAt: number; machine?: string; herdr?: HerdrLocation & { parentWorkspaceId?: string } };
export type Transition = { id: string; phase: "prepared" | "destination-started"; from: string; to: string; sourceSession: string; destinationSession: string; startedAt: number; broker?: { record: string; execution?: import("./output.ts").TeleportExecution; expectedModel: import("./remote.ts").ModelIdentity; restart?: { requestId: string; resultFile: string; beforeVersion: string; discardResult?: boolean } } };
export type TeleportState = { version: 1; active?: Location; history: HistoryEntry[]; resources: Record<string, Resource>; transition?: Transition; machine?: string; returnRoute?: ReturnRoute; pendingRemote?: { id: string; receipt: string } };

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
  const value = JSON.parse(readFileSync(stateFile(dir), "utf8")) as TeleportState;
  if (value.version !== STATE_VERSION) throw new Error(`Unsupported Teleport state version: ${String(value.version)}`);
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
  if (state.transition && !state.transition.broker) {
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
    state.history.push({ from: t.from, to: state.active?.cwd ?? t.to, at: Date.now(), status: "reconciled" });
    delete state.transition;
  }
  if (state.active && !state.active.cwd.startsWith("ssh://") && !existsSync(state.active.sessionFile)) delete state.active;
  for (const [id, resource] of Object.entries(state.resources)) if (resource.machine === state.machine && !existsSync(resource.path)) delete state.resources[id];
  writeState(dir, state);
  return state;
}

/** Preserve other machines' ownership while accepting current resources and deletions from the returning machine. */
export function mergeMachineResources(original: Record<string, Resource>, returned: Record<string, Resource>, machine: string): Record<string, Resource> {
  return {
    ...Object.fromEntries(Object.entries(original).filter(([, resource]) => resource.machine !== machine)),
    ...Object.fromEntries(Object.entries(returned).filter(([, resource]) => resource.machine === machine)),
  };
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
function primaryRepo(repo: string): string {
  const first = git(repo, ["worktree", "list", "--porcelain"]).split("\n")[0];
  if (!first?.startsWith("worktree ")) throw new Error("Git did not return a primary checkout.");
  return canonical(gitOutputPath(repo, first.slice("worktree ".length)));
}

/** Preserve only a primary checkout when its last agent pane leaves; never add shells to worktrees or plain directories. */
export function preserveHerdrSourceWorkspace(context: HerdrContext, cwd: string): void {
  const panes = runHerdr(context, ["pane", "list", "--workspace", context.workspaceId]).panes;
  if (!Array.isArray(panes) || !panes.some((pane) => pane.pane_id === context.paneId && pane.workspace_id === context.workspaceId)) {
    throw new Error("Herdr source pane is no longer in its workspace.");
  }
  if (panes.some((pane) => pane.workspace_id === context.workspaceId && pane.pane_id !== context.paneId)) return;
  const checkout = runHerdr(context, ["workspace", "get", context.workspaceId]).workspace?.worktree;
  let primary = checkout?.is_linked_worktree === false;
  if (!checkout) {
    // Herdr may not have detected Git metadata yet, especially for manually opened workspaces.
    try { primary = canonical(gitOutputPath(cwd, git(cwd, ["rev-parse", "--show-toplevel"]))) === primaryRepo(cwd); } catch { /* Non-Git directories need no replacement shell. */ }
  }
  if (!primary) return;
  runHerdr(context, ["tab", "create", "--workspace", context.workspaceId, "--cwd", cwd, "--label", "shell", "--no-focus"]);
}
/** Prepare a safe destination tab named after the Pi session, or its folder if unnamed. */
export function prepareHerdrDestination(context: HerdrContext, target: string, owned?: Resource["herdr"], sessionName?: string): PreparedDestination {
  assertHerdrContext(context);
  return prepareDestination(context, target, owned, sessionName);
}

/** The source agent's App space and tab names, mirrored on the destination machine. */
export type ArrivalPlacement = { space: string; tab?: string };

/**
 * Prepare an arrival through a verified connection, without reusing any caller's pane.
 * With `program`, Herdr App starts it as the new terminal's program instead of a shell.
 */
export function prepareHerdrArrival(context: HerdrContext, target: string, sessionName?: string, placement?: ArrivalPlacement, program?: string[]): PreparedDestination {
  return prepareDestination(context, target, undefined, sessionName, true, placement, program);
}

type PreparedDestination = { location: HerdrLocation; rollback: () => void; rollbackArgs: string[] };

/**
 * An App space lives on one machine, so a move to another machine cannot stay in the source space.
 * Arrive in the destination machine's space with the source space's name, made when missing, in a
 * tab named like the source tab.
 */
function prepareMirroredAppDestination(context: HerdrContext, target: string, placement: ArrivalPlacement, label: string, program?: string[]): PreparedDestination {
  const tab = placement.tab || label;
  const space = appSpaces(context).find((space) => space.name === placement.space);
  const start = program ? ["--argv", JSON.stringify(program)] : [];
  const result = space
    ? runHerdr(context, ["tab", "create", "--workspace", space.id, "--cwd", target, "--label", tab, "--no-focus", ...start])
    : runHerdr(context, ["workspace", "create", "--cwd", target, "--label", placement.space, "--tab-label", tab, "--no-focus", ...start]);
  const location = herdrLocation(context, result);
  const rollbackArgs = space ? ["tab", "close", location.tabId] : ["workspace", "close", location.workspaceId];
  return { location, rollbackArgs, rollback: () => { runHerdr(context, rollbackArgs); } };
}

/** App has public spaces/tabs, not worktree commands. Git owns checkout operations. */
function prepareAppDestination(context: HerdrContext, target: string, checkout: boolean, owned: Resource["herdr"] | undefined, label: string, separateWorkspace: boolean, program?: string[]): PreparedDestination {
  const spaces = appSpaces(context).filter((space) => !space.machine);
  const space = checkout
    ? spaces.find((space) => space.folder && canonical(space.folder) === canonical(target))
    : separateWorkspace ? undefined : spaces.find((space) => space.id === context.workspaceId);
  if (!program && space && owned && sameHerdrConnection(context, owned) && space.id === owned.workspaceId && space.tabs.length === 1 && space.tabs[0].id === owned.tabId && space.tabs[0].terminals.length === 1 && space.tabs[0].terminals[0].terminal === owned.paneId && isHerdrShell(context, owned.paneId)) {
    runHerdr(context, ["tab", "rename", owned.tabId, label]);
    const rollbackArgs = ["tab", "close", owned.tabId];
    return { location: { ...owned }, rollbackArgs, rollback: () => { runHerdr(context, rollbackArgs); } };
  }
  const start = program ? ["--argv", JSON.stringify(program)] : [];
  const result = space
    ? runHerdr(context, ["tab", "create", "--workspace", space.id, "--cwd", target, "--label", label, "--no-focus", ...start])
    : runHerdr(context, ["workspace", "create", "--cwd", target, "--label", label, "--no-focus", ...start]);
  const location = herdrLocation(context, result);
  const rollbackArgs = space ? ["tab", "close", location.tabId] : ["workspace", "close", location.workspaceId];
  return { location, rollbackArgs, rollback: () => { runHerdr(context, rollbackArgs); } };
}
function prepareDestination(context: HerdrContext, target: string, owned?: Resource["herdr"], sessionName?: string, separateWorkspace = false, placement?: ArrivalPlacement, program?: string[]): PreparedDestination {
  const label = sessionName || basename(target) || target;
  if (context.backend === "app" && placement?.space) return prepareMirroredAppDestination(context, target, placement, label, program);
  let checkout = false;
  try { checkout = canonical(gitOutputPath(target, git(target, ["rev-parse", "--show-toplevel"]))) === canonical(target); } catch { /* Plain directories use the current workspace. */ }
  if (context.backend === "app") return prepareAppDestination(context, target, checkout, owned, label, separateWorkspace, program);
  if (program) throw new Error("Only Herdr App starts a program in a new terminal.");
  if (checkout) {
    const opened = runHerdr(context, ["worktree", "open", "--cwd", primaryRepo(target), "--path", target, "--no-focus"]);
    const location = herdrLocation(context, opened, target);
    const ownShell = owned && sameHerdrConnection(context, owned) && owned.paneId === location.paneId && opened.workspace.pane_count === 1;
    if ((!opened.already_open || ownShell) && isHerdrShell(context, location.paneId)) {
      const rollbackArgs = opened.already_open ? ["tab", "close", location.tabId] : ["workspace", "close", location.workspaceId];
      const rollback = () => { runHerdr(context, rollbackArgs); };
      try { runHerdr(context, ["tab", "rename", location.tabId, label]); }
      catch (error) { try { rollback(); } catch {} throw error; }
      return { location, rollback, rollbackArgs };
    }
    const tab = runHerdr(context, ["tab", "create", "--workspace", location.workspaceId, "--cwd", target, "--label", label, "--no-focus"]);
    const next = herdrLocation(context, { ...tab, workspace: opened.workspace });
    return { location: next, rollback: () => { runHerdr(context, ["tab", "close", next.tabId]); }, rollbackArgs: ["tab", "close", next.tabId] };
  }
  if (separateWorkspace) {
    const created = runHerdr(context, ["workspace", "create", "--cwd", target, "--label", label, "--no-focus"]);
    const location = herdrLocation(context, created);
    return { location, rollback: () => { runHerdr(context, ["workspace", "close", location.workspaceId]); }, rollbackArgs: ["workspace", "close", location.workspaceId] };
  }
  const tab = runHerdr(context, ["tab", "create", "--workspace", context.workspaceId, "--cwd", target, "--label", label, "--no-focus"]);
  const location = herdrLocation(context, { ...tab, workspace: { workspace_id: context.workspaceId } });
  return { location, rollback: () => { runHerdr(context, ["tab", "close", location.tabId]); }, rollbackArgs: ["tab", "close", location.tabId] };
}
/** Create a linked checkout with Git and record its ownership independently of UI. */
export function createManagedWorktree(input: { repo: string; branch: string; base?: string; path?: string; stateDir: string; herdr?: HerdrContext }): Resource {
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
export function removeManagedWorktree(input: { repo: string; id: string; stateDir: string; herdr?: HerdrContext }): Resource {
  const state = readState(input.stateDir);
  const resource = state.resources[input.id];
  if (!resource || resource.owner !== "pi-agent-teleport") throw new Error(`Resource ${input.id} is not owned by Teleport.`);
  if (resource.machine !== state.machine) throw new Error("Return to the owning machine before removing this worktree.");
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
