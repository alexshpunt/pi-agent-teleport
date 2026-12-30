import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, test } from "vitest";
import { createManagedWorktree, readState, reconcileState, removeManagedWorktree, writeState } from "./core.ts";

const fixtures: string[] = [];
afterEach(() => fixtures.splice(0).forEach((path) => rmSync(path, { recursive: true, force: true })));

function repo() {
  mkdirSync(resolve(".tmp"), { recursive: true });
  const directory = mkdtempSync(resolve(".tmp/core-test-"));
  fixtures.push(directory);
  const root = join(directory, "repo");
  mkdirSync(root);
  execFileSync("git", ["init", "-b", "main"], { cwd: root });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: root });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: root });
  writeFileSync(join(root, "README"), "test");
  execFileSync("git", ["add", "."], { cwd: root });
  execFileSync("git", ["commit", "-m", "initial"], { cwd: root });
  return root;
}

test("reconciliation never prunes or removes resources belonging to another machine", () => {
  mkdirSync(resolve(".tmp"), { recursive: true });
  const stateDir = mkdtempSync(resolve(".tmp/machine-state-"));
  fixtures.push(stateDir);
  const state = readState(stateDir);
  state.machine = "vps";
  state.active = { cwd: "ssh://other/root/project", sessionFile: "/missing/on/this/host/session.jsonl" };
  state.resources.foreign = { id: "foreign", owner: "pi-agent-teleport", kind: "git-worktree", repo: "/source/repo", path: "/source/worktree", branch: "owned", createdAt: 1 };
  writeState(stateDir, state);
  expect(reconcileState(stateDir).resources.foreign).toEqual(state.resources.foreign);
  expect(readState(stateDir).active).toEqual(state.active);
  expect(() => removeManagedWorktree({ repo: "/source/repo", id: "foreign", stateDir })).toThrow("/source/worktree is a worktree of the machine where this session began, not of this one.");
});
test("records of earlier versions for moves between machines and through a broker are dropped", () => {
  mkdirSync(resolve(".tmp"), { recursive: true });
  const stateDir = mkdtempSync(resolve(".tmp/retired-state-"));
  fixtures.push(stateDir);
  const history = [{ from: "/source", to: "/project", at: 1, status: "completed" }];
  writeFileSync(join(stateDir, "state.json"), JSON.stringify({
    version: 1, history, resources: {},
    pendingRemote: { operationId: "move", target: "ssh://worker/project" },
    returnRoute: { previous: "/source", socket: "socket", token: "token", operationId: "move" },
    transition: { id: "x", phase: "prepared", from: "/project", to: "/next", sourceSession: "/a.jsonl", destinationSession: "/b.jsonl", startedAt: 1, broker: { socket: "socket" } },
  }));
  expect(readState(stateDir)).toEqual({ version: 1, history, resources: {} });
  expect(reconcileState(stateDir)).toEqual({ version: 1, history, resources: {} });
});
test("an interrupted move in a session that arrived from another machine is recorded with this machine", () => {
  mkdirSync(resolve(".tmp"), { recursive: true });
  const stateDir = mkdtempSync(resolve(".tmp/interrupted-state-"));
  fixtures.push(stateDir);
  const sourceSession = join(stateDir, "source.jsonl");
  writeFileSync(sourceSession, "{}\n");
  writeState(stateDir, { version: 1, machine: "workstation", history: [], resources: {}, transition: {
    id: "x", phase: "prepared", from: "/project", to: "/next", sourceSession, destinationSession: "/missing.jsonl", startedAt: 1,
  } });
  expect(reconcileState(stateDir).history).toMatchObject([{ from: "ssh://workstation/project", to: "ssh://workstation/project", status: "reconciled" }]);
});
describe("managed worktrees", () => {
  test("creates a checkout at the requested relative path", () => {
    const root = repo();
    const managed = createManagedWorktree({ repo: root, branch: "owned", base: "main", path: "checkouts/owned", stateDir: join(root, ".state") });
    expect(managed.path).toBe(join(root, "checkouts", "owned"));
    expect(readState(join(root, ".state")).resources[managed.id]).toEqual(managed);
  });

  test("refuses a dirty worktree and retains ownership", () => {
    const root = repo();
    const stateDir = join(root, ".state");
    const managed = createManagedWorktree({ repo: root, branch: "owned", stateDir });
    writeFileSync(join(managed.path, "dirty"), "keep me");
    expect(() => removeManagedWorktree({ repo: root, id: managed.id, stateDir })).toThrow();
    expect(readState(stateDir).resources[managed.id]).toEqual(managed);
  });

  test("removes only a worktree with matching durable ownership", () => {
    const root = repo();
    const stateDir = join(root, ".state");
    const managed = createManagedWorktree({ repo: root, branch: "owned", stateDir });
    expect(readState(stateDir).resources[managed.id]?.path).toBe(managed.path);
    const removed = removeManagedWorktree({ repo: root, id: managed.id, stateDir });
    expect(removed).toEqual(managed);
    expect(readState(stateDir).resources[managed.id]).toBeUndefined();
    expect(() => execFileSync("git", ["show-ref", "--verify", `refs/heads/${managed.branch}`], { cwd: root, stdio: "pipe" })).toThrow();

    const foreign = join(root, "foreign");
    execFileSync("git", ["worktree", "add", "-b", "foreign", foreign], { cwd: root, stdio: "pipe" });
    expect(() => removeManagedWorktree({ repo: root, id: "missing", stateDir })).toThrow(/owned/);
  });

  test("startup reconciliation keeps the source for a merely prepared destination", () => {
    const root = repo();
    const stateDir = join(root, ".state-prepared");
    const sourceSession = join(root, "source.jsonl");
    const destinationSession = join(root, "destination.jsonl");
    writeFileSync(sourceSession, "source");
    writeFileSync(destinationSession, "destination");
    writeState(stateDir, { version: 1, history: [], resources: {}, transition: { id: "prepared", phase: "prepared", from: root, to: join(root, "next"), sourceSession, destinationSession, startedAt: 1 } });

    const state = reconcileState(stateDir);

    expect(state.active).toEqual({ cwd: root, sessionFile: sourceSession });
    expect(state.transition).toBeUndefined();
  });

  test("startup reconciliation records an interrupted move without inventing an active session", () => {
    const root = repo();
    const stateDir = join(root, ".state");
    writeState(stateDir, { version: 1, active: { sessionFile: "/gone", cwd: root }, history: [], resources: {}, transition: { id: "x", phase: "prepared", from: root, to: join(root, "next"), sourceSession: "/gone", destinationSession: "/also-gone", startedAt: 1 } });
    const state = reconcileState(stateDir);
    expect(state.active).toBeUndefined();
    expect(state.transition).toBeUndefined();
    expect(state.history.at(-1)?.status).toBe("reconciled");
  });
});
