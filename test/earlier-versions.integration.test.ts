import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, test } from "vitest";
import { startPi } from "./fixtures/rpc-pi.ts";

const sessionId = (file: string) => (JSON.parse(readFileSync(file, "utf8").split("\n")[0]) as { id: string }).id;

/** Give a saved session the state that an earlier version left, and open it in a new Pi. */
async function reopenWith(state: (folders: { here: string; session: string }) => object) {
  const first = startPi();
  await first.turn("hello", 1);
  const session = first.sessionIn(first.here)!;
  await first.stop();
  const stateFile = join(first.root, "agent", "teleport", sessionId(session), "state.json");
  mkdirSync(dirname(stateFile), { recursive: true });
  writeFileSync(stateFile, JSON.stringify({ version: 1, resources: {}, ...state({ here: first.here, session }) }));
  const pi = startPi(undefined, { root: first.root, session });
  return { pi, session, state: () => JSON.parse(readFileSync(stateFile, "utf8")) as Record<string, unknown> };
}

test("a session with an unfinished move of an earlier version opens and moves to a local folder", async () => {
  const { pi, state } = await reopenWith(({ here, session }) => ({
    active: { cwd: here, sessionFile: session }, history: [],
    pendingRemote: { operationId: "move", target: "ssh://worker/project" },
    returnRoute: { previous: "ssh://worker/project", socket: "/gone.sock", token: "token", operationId: "move" },
    transition: { id: "x", phase: "prepared", from: here, to: "/gone", sourceSession: session, destinationSession: "/gone.jsonl", startedAt: 1, broker: { socket: "/gone.sock" } },
  }));
  await pi.turn(`jump ${pi.there}`, 2);
  expect(pi.sessionIn(pi.there)).toBeDefined();
  expect(pi.sessionIn(pi.here)).toBeUndefined();
  expect(pi.extensionErrors()).toEqual([]);
  expect(Object.keys(state()).sort()).toEqual(["active", "history", "resources", "version"]);
}, 90_000);

test("neither back nor jump leaves this machine, and the session stays where it is", async () => {
  const { pi, session } = await reopenWith(({ here, session }) => ({
    active: { cwd: here, sessionFile: session }, history: [{ from: "ssh://worker/project", to: here, at: 1, status: "completed" }],
  }));
  await pi.turn("back", 1);
  await pi.turn("jump ssh://worker/other", 1);
  expect(pi.sessions()).toEqual([session]);
  const text = readFileSync(session, "utf8");
  for (const target of ["ssh://worker/project", "ssh://worker/other"]) expect(text).toContain(`${target} is not a folder on this machine. Teleport moves sessions only between local folders. The session stays in ${pi.here}.`);
}, 90_000);

test("a session that came from another machine returns to a folder of this one", async () => {
  const { pi } = await reopenWith(({ here, session }) => ({
    machine: "workstation", active: { cwd: here, sessionFile: session },
    history: [{ from: `ssh://workstation${join(dirname(here), "there")}`, to: `ssh://workstation${here}`, at: 1, status: "completed" }],
  }));
  await pi.turn("back", 2);
  expect(pi.sessionIn(pi.there)).toBeDefined();
  expect(pi.sessionIn(pi.here)).toBeUndefined();
}, 90_000);

test("back does not take a folder of the machine where the session began for one of this machine", async () => {
  const { pi, session } = await reopenWith(({ here, session }) => ({
    machine: "workstation", active: { cwd: here, sessionFile: session },
    history: [{ from: join(dirname(here), "there"), to: `ssh://workstation${here}`, at: 1, status: "completed" }],
  }));
  await pi.turn("back", 1);
  expect(pi.sessions()).toEqual([session]);
  expect(readFileSync(session, "utf8")).toContain(`${pi.there} is a folder of the machine where this session began, not of this one.`);
}, 90_000);
