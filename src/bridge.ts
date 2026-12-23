import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { carryArchive, readArchiveChunk, writeArchiveChunk, type ArchiveChunk } from "./archive.ts";
import { mergeMachineResources, prepareHerdrArrival, preserveHerdrSourceWorkspace, readState, writeState, type ArrivalPlacement, type TeleportState } from "./core.ts";
import { assertHerdrContext, guardedLaunch, launchProgram, readHerdrPane, runCore, runHerdr, shellOwnsForeground, withOutput, type HerdrContext } from "./herdr.ts";
import type { TeleportExecution } from "./output.ts";
import { agentDirectory, arrivalGuardFile, requestController, MAX_PACKET, hasSessionProcess, qualifyLocation, relocateSession, runtimeFingerprint, runtimeRevision, UnknownRemoteOutcome, remoteNodeCommand, waitForForward, sshOptions, validateReady, ownershipReceiptName, type OwnershipReceipt, type ReadyIdentity, type RemoteMove, type ReturnRoute, type ModelIdentity } from "./remote.ts";

import { runAppProxy } from "./app.ts";
const implementation = runtimeFingerprint();
type Arrival = {
  operationId: string; sessionId: string; sessionText: string; path: string; sessionName?: string;
  state: TeleportState; connection: HerdrContext; callback: Pick<ReturnRoute, "socket" | "token">;
  fingerprint: string; sourceRevision?: string; from: string; to: string; execution: TeleportExecution; piCommand?: string[];
  expectedModel: ModelIdentity; sourcePlatform: NodeJS.Platform; sourceBashHidden: boolean;
  dormantSource?: { operationId: string; sessionFile: string; cwd: string; snapshot: string };
  placement?: ArrivalPlacement;
  helperBinding?: import("./remote.ts").HelperBinding;
};
/** Accept only plain names from the other endpoint. */
function validPlacement(value: unknown): ArrivalPlacement | undefined {
  const placement = value as ArrivalPlacement | undefined;
  if (!placement || typeof placement.space !== "string" || !placement.space.trim() || placement.space.length > 200) return undefined;
  if (placement.tab !== undefined && (typeof placement.tab !== "string" || !placement.tab.trim() || placement.tab.length > 200)) return { space: placement.space };
  return placement.tab === undefined ? { space: placement.space } : { space: placement.space, tab: placement.tab };
}
type Prepared = {
  operationId: string; sessionId: string; dir: string; stateDir: string; sessionFile: string; cwd: string; agentDir: string;
  location: HerdrContext; rollbackArgs: string[]; fingerprint: string;
};

function save(path: string, value: unknown): void {
  const temporary = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temporary, JSON.stringify(value), { mode: 0o600, flag: "wx" });
  renameSync(temporary, path);
}
function identity(prepared: Prepared): ReadyIdentity {
  return { operationId: prepared.operationId, sessionId: prepared.sessionId, fingerprint: prepared.fingerprint, cwd: prepared.cwd, sessionFile: prepared.sessionFile, paneId: prepared.location.paneId, agentDir: prepared.agentDir };
}
function connection(session: string): HerdrContext { return { session, workspaceId: "", tabId: "", paneId: "" }; }

type ArrivalProcessInfo = { shell_pid?: number; foreground_process_group_id?: number; foreground_processes?: Array<{ pid: number; cwd?: string; argv?: string[] }> };

/** Observe launch without turning a missing callback or transient query failure into rollback. */
export function watchArrival(input: { failure?: () => string | undefined | Promise<string | undefined>; observe: () => ArrivalProcessInfo | undefined | Promise<ArrivalProcessInfo | undefined>; output: () => string | undefined | Promise<string | undefined> }): { ready: Promise<void>; resolve: () => void; reject: (error: Error) => void } {
  let running = false;
  let settled = false;
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const ready = new Promise<void>((accept, refuse) => { resolve = accept; reject = refuse; });
  const finish = (error?: Error) => {
    if (settled) return;
    settled = true;
    clearInterval(poll);
    if (error) reject(error); else resolve();
  };
  let observing = false;
  const poll = setInterval(async () => {
    if (observing || settled) return;
    observing = true;
    try {
      const failure = await input.failure?.();
      if (failure) { finish(new Error(withOutput(failure, await input.output()))); return; }
      const info = await input.observe();
      if (!info) return;
      if (info.foreground_processes?.length && !shellOwnsForeground(info)) running = true;
      else if (shellOwnsForeground(info) && running) {
        finish(new Error(withOutput("Destination Pi exited before it was ready. The source is retained.", await input.output())));
        return;
      }
    } catch { /* Observation failed; no destination failure has been established. */ }
    finally { observing = false; }
  }, 2_000);
  return { ready, resolve: () => finish(), reject: (error) => finish(error) };
}

/**
 * The connection for a session that returns to the terminal it left. The source Pi may have reached the App
 * through the controller of an earlier move; that controller ended when the source Pi left, so its route is
 * dropped and the returning Pi finds the App as a Pi started on this machine does.
 */
export function returnConnection(source: HerdrContext): HerdrContext {
  const { appRoute: _ended, ...connection } = source;
  return connection;
}

/** Stage only owned files and a new native Herdr arrival; do not activate the conversation. */
export function stageArrival(input: Arrival): Prepared {
  if (input.fingerprint !== implementation) throw new Error(`Teleport differs between the machines: the source runs ${input.sourceRevision || "an unknown revision"}, this machine runs ${runtimeRevision()}. Put both on the same revision, then retry.`);
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(input.sessionId) || !/^[a-f0-9-]+$/.test(input.operationId)) throw new Error("Invalid Teleport handoff identity.");
  if (input.execution?.sessionId !== input.sessionId) throw new Error("Teleport execution does not match the transferred session.");
  if (typeof input.expectedModel?.provider !== "string" || !input.expectedModel.provider || typeof input.expectedModel?.id !== "string" || !input.expectedModel.id || !["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(input.expectedModel.thinkingLevel)) throw new Error("The source model identity is missing.");
  const command = input.connection.backend === "app" || process.platform === "win32" ? input.piCommand : ["pi"];
  if (!command?.length || command.some((arg) => typeof arg !== "string")) throw new Error("The arrival has no verified Pi launch command.");
  const cwd = realpathSync(input.path);
  if (!statSync(cwd).isDirectory()) throw new Error("The Teleport destination is not a directory.");
  const text = relocateSession(input.sessionText, input.sessionId, cwd);
  if (input.helperBinding && (typeof input.helperBinding.root !== "string" || !input.helperBinding.root || input.helperBinding.session !== input.sessionId || typeof input.helperBinding.operationId !== "string" || !input.helperBinding.operationId || typeof input.helperBinding.token !== "string" || !input.helperBinding.token)) throw new Error("Invalid helper ownership binding.");
  const stateDir = join(agentDirectory(), "teleport", input.sessionId);
  const old = readState(stateDir);
  if (old.active && !old.active.cwd.startsWith("ssh://") && existsSync(old.active.sessionFile) && !retireAbandonedTranscript(stateDir, old.active.sessionFile)) {
    const dormant = input.dormantSource;
    if (!dormant || old.pendingRemote?.id !== dormant.operationId || old.active.sessionFile !== dormant.sessionFile || old.active.cwd !== dormant.cwd || readFileSync(dormant.sessionFile, "utf8") !== dormant.snapshot) {
      throw new Error("This machine already has a resumable copy of the session. Inspect it before retrying the handoff.");
    }
  }
  const arrivals = join(stateDir, "arrivals");
  mkdirSync(arrivals, { recursive: true, mode: 0o700 });
  const dir = join(arrivals, input.operationId);
  mkdirSync(dir, { mode: 0o700 });
  save(join(dir, "previous-state.json"), old);
  const sessionFile = join(dir, "session.jsonl");
  writeFileSync(sessionFile, text, { mode: 0o600, flag: "wx" });
  const handoff = join(dir, "handoff.json");
  const appContext = input.connection.appRoute || input.connection.appSsh ? join(dir, "app-context.json") : "";
  const launch = [...command, "--extension", arrivalGuardFile, "--approve", "--session", sessionFile, "/__teleport_arrival"];
  const launchEnv = { PI_CODING_AGENT_DIR: agentDirectory(), PI_TELEPORT_HANDOFF: handoff, PI_TELEPORT_APP_CONTEXT: appContext };
  // Herdr App starts Pi as the new terminal's program: typing into a shell is slow (PowerShell
  // processes pasted text one key at a time). Pi waits for handoff.json, written last below.
  const program = input.connection.backend === "app" ? launchProgram(launch, join(dir, "exited.json"), launchEnv, handoff) : undefined;
  let destination: ReturnType<typeof prepareHerdrArrival> | undefined;
  try {
    destination = prepareHerdrArrival(input.connection, cwd, input.sessionName, validPlacement(input.placement), program);
    const prepared: Prepared = { operationId: input.operationId, sessionId: input.sessionId, dir, stateDir, sessionFile, cwd, agentDir: agentDirectory(), location: destination.location, rollbackArgs: destination.rollbackArgs, fingerprint: input.fingerprint };
    save(join(dir, "prepared.json"), prepared);
    const state = structuredClone(input.state);
    delete state.transition;
    state.active = { cwd, sessionFile, herdr: prepared.location };
    state.history.push({ from: input.from, to: input.to, at: Date.now(), status: "completed", toHerdr: prepared.location });
    save(join(dir, "next-state.json"), state);
    if (appContext) save(appContext, input.connection);
    if (input.helperBinding) {
      const { root, session, operationId } = input.helperBinding;
      runCore(input.connection, ["label", prepared.location.paneId, `herdr.helper-root=${JSON.stringify({ root, session, operationId })}`]);
    }
    save(handoff, { ...input.callback, ...identity(prepared), commitFile: join(dir, "committed.json"), execution: input.execution, expectedModel: input.expectedModel, sourcePlatform: input.sourcePlatform, sourceBashHidden: input.sourceBashHidden, helperBinding: input.helperBinding });
    if (!program) runHerdr(input.connection, ["pane", "run", prepared.location.paneId, guardedLaunch(launch, join(dir, "exited.json"), launchEnv)]);
    return prepared;
  } catch (error) {
    if (!destination) throw new UnknownRemoteOutcome(`Native arrival preparation is unconfirmed. Inspect ${dir} and the destination Herdr state before retrying.`);
    try { destination.rollback(); }
    catch { throw new UnknownRemoteOutcome(`Prepared destination cleanup is unconfirmed. Inspect ${dir} before retrying.`); }
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

/** Publish the prepared state before releasing the destination's continuation gate. */
export function commitArrival(prepared: Prepared): void {
  const state = JSON.parse(readFileSync(join(prepared.dir, "next-state.json"), "utf8")) as TeleportState;
  writeState(prepared.stateDir, state);
  save(join(prepared.dir, "committed.json"), { ok: true });
}

type OwnershipObservation = { receipt?: OwnershipReceipt; exited: boolean };

function ownershipStatus(dir: string): OwnershipObservation {
  const receipt = join(dir, ownershipReceiptName);
  return {
    receipt: existsSync(receipt) ? JSON.parse(readFileSync(receipt, "utf8")) : undefined,
    exited: existsSync(join(dir, "exited.json")),
  };
}

/** A committed arrival proves ownership on disk; the return channel need not acknowledge that proof. */
export async function confirmHelperOwnership(
  expected: ReadyIdentity,
  operationId: string,
  pid: number | undefined,
  observe: () => Promise<OwnershipObservation>,
  pause = () => new Promise<void>((resolve) => setTimeout(resolve, 1_000)),
): Promise<void> {
  for (;;) {
    const current = await observe().catch(() => undefined);
    if (current?.receipt) {
      validateReady(expected, current.receipt);
      if (current.receipt.bindingOperationId !== operationId || current.receipt.pid !== pid)
        throw new UnknownRemoteOutcome("The destination ownership receipt belongs to a different arrival.");
      return;
    }
    if (current?.exited) throw new UnknownRemoteOutcome("The committed destination exited before confirming ownership.");
    await pause();
  }
}

/** Roll back only an uncommitted arrival that this controller prepared. */
export function abortArrival(prepared: Prepared): void {
  if (existsSync(join(prepared.dir, "committed.json"))) throw new Error("Destination already committed; refusing rollback.");
  runHerdr(prepared.location, prepared.rollbackArgs);
  const current = readState(prepared.stateDir);
  if (current.active?.sessionFile === prepared.sessionFile) {
    const published = JSON.parse(readFileSync(join(prepared.dir, "next-state.json"), "utf8"));
    if (JSON.stringify(current) !== JSON.stringify(published)) throw new UnknownRemoteOutcome("The uncommitted destination state changed; inspect it before restoring the prior state.");
    writeState(prepared.stateDir, JSON.parse(readFileSync(join(prepared.dir, "previous-state.json"), "utf8")));
  }
  rmSync(prepared.dir, { recursive: true, force: true });
}

export type SessionCleanup = { sourcePid: number; sessionFile: string; dev: number; ino: number };

/**
 * How long a worker waits for the source Pi to exit after a confirmed handoff. Pi shuts down on its own,
 * but its shutdown hooks may first stop the agent's tool processes, which can take far longer than a moment.
 */
export const SOURCE_EXIT_LIMIT_MS = 60_000;
/** How often a controller checks over SSH that its destination terminal still exists. */
export const DESTINATION_CHECK_MS = 60_000;

/** Delete only the recorded transcript after its source process has exited. */
export async function retireSessionFile(input: SessionCleanup): Promise<void> {
  if (!Number.isSafeInteger(input.sourcePid) || input.sourcePid <= 0) throw new Error("Invalid source process identity.");
  const deadline = Date.now() + SOURCE_EXIT_LIMIT_MS;
  while (true) {
    try { process.kill(input.sourcePid, 0); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") break; throw error; }
    if (Date.now() >= deadline) throw new Error("The source process has not exited; its transcript is retained.");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if (!existsSync(input.sessionFile)) return;
  const stat = lstatSync(input.sessionFile);
  if (!stat.isFile() || stat.dev !== input.dev || stat.ino !== input.ino) throw new Error("The source transcript was replaced; it is retained.");
  rmSync(input.sessionFile);
}
/**
 * Finish a cleanup that gave up waiting for its source Pi: once that process is gone and the
 * transcript is still the recorded file, nothing can resume it. A live or unknown process, or
 * a replaced file, keeps the transcript.
 */
export function retireAbandonedTranscript(stateDir: string, sessionFile: string): boolean {
  const cleanups = join(stateDir, "cleanup");
  if (!existsSync(cleanups)) return false;
  for (const entry of readdirSync(cleanups)) {
    let record: SessionCleanup;
    try { record = JSON.parse(readFileSync(join(cleanups, entry, "session.json"), "utf8")); }
    catch { continue; } // Other cleanup kinds have no session record.
    if (record.sessionFile !== sessionFile || !Number.isSafeInteger(record.sourcePid) || record.sourcePid <= 0) continue;
    try { process.kill(record.sourcePid, 0); return false; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") return false; }
    const stat = lstatSync(sessionFile);
    if (!stat.isFile() || stat.dev !== record.dev || stat.ino !== record.ino) return false;
    rmSync(sessionFile);
    return true;
  }
  return false;
}
export type AppSourceCleanup = { context: HerdrContext; sourcePid: number; cwd: string; sessionFile: string; retireRoute?: Pick<ReturnRoute, "socket" | "token" | "operationId"> };

function appSourceGone(input: AppSourceCleanup): boolean {
  try { process.kill(input.sourcePid, 0); return false; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return true; throw error; }
}
async function waitForAppSourceExit(input: AppSourceCleanup): Promise<boolean> {
  const deadline = Date.now() + SOURCE_EXIT_LIMIT_MS;
  while (!appSourceGone(input)) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return true;
}
/** The source pane holds the recorded Pi, only its shell (after Pi exited), or something Teleport must not touch. */
function appSourceOccupant(input: AppSourceCleanup): "source" | "shell" | "other" {
  assertHerdrContext(input.context);
  const info = runHerdr(input.context, ["pane", "process-info", "--pane", input.context.paneId]).process_info;
  if (hasSessionProcess(info?.foreground_processes, input.sourcePid, input.cwd, input.sessionFile)) return "source";
  return appSourceGone(input) && shellOwnsForeground(info) ? "shell" : "other";
}
function assertCleanupOwnership(input: AppSourceCleanup): void {
  if (input.context.backend !== "app" || !Number.isSafeInteger(input.sourcePid) || input.sourcePid <= 0) throw new Error("Invalid App cleanup ownership.");
}
function assertAppSource(input: AppSourceCleanup): void {
  if (appSourceOccupant(input) === "other") throw new Error("The source pane no longer has its recorded occupant; it was left unchanged.");
}

/** Close only the original App occupant and wait for its process to exit. */
export async function retireAppSource(input: AppSourceCleanup): Promise<void> {
  assertCleanupOwnership(input);
  const route = input.retireRoute || input.context.appRoute;
  // A pane that cannot be observed after its program exited was closed by that exit.
  const observe = (): ReturnType<typeof appSourceOccupant> | Error => {
    try { return appSourceOccupant(input); }
    catch (error) { return error instanceof Error ? error : new Error(String(error)); }
  };
  let occupant = observe();
  if (occupant !== "source" && occupant !== "shell" && !appSourceGone(input)) {
    // The source Pi shuts itself down after the handoff. Until then a Windows observation can be
    // empty or fail (a descendant was unreadable), and `pwsh -NoExit -Command pi` keeps its shell afterwards.
    if (!await waitForAppSourceExit(input)) throw occupant instanceof Error ? occupant : new Error("The source process has not exited and its pane could not be verified; it was left unchanged.");
    occupant = observe();
  }
  if (occupant === "other") throw new Error("The source pane no longer has its recorded occupant; it was left unchanged.");
  if (!(occupant instanceof Error)) {
    let paneError: unknown;
    try { runHerdr(input.context, ["pane", "close", input.context.paneId]); }
    catch (error) { paneError = error; }
    if (!await waitForAppSourceExit(input)) throw new Error("The source process has not exited; its transcript is retained.");
    if (paneError) throw paneError;
  }
  if (route) await requestController(route, { action: "app-retired", operationId: route.operationId });
}
/** Run desktop cleanup from an independent SSH process, outside the retiring terminal's job. */
export async function retireDesktopSource(input: AppSourceCleanup): Promise<void> {
  assertCleanupOwnership(input);
  try { assertAppSource(input); }
  catch (error) {
    // The source may already have exited and its terminal disappeared. Do not touch another pane.
    if (appSourceGone(input)) return;
    throw error;
  }
  preserveHerdrSourceWorkspace(input.context, input.cwd);
  await retireAppSource(input);
}
/**
 * False only when the destination Pi has exited or its core reports the terminal finished or gone; other
 * failures throw. The process matters too: a pane started through a login shell keeps that shell after Pi quits.
 */
export function destinationAlive(location: HerdrContext, pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("Invalid destination process identity.");
  try { process.kill(pid, 0); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return false; if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error; }
  try {
    const terminal = runCore(location, ["get", location.paneId]);
    return terminal.address === location.paneId && terminal.state === "live";
  } catch (error) {
    const stderr = String((error as { stderr?: Buffer | string }).stderr ?? "");
    if ((error as { status?: number }).status === 3 && stderr.includes(`no terminal "${location.paneId}"`)) return false;
    throw error;
  }
}
function endpoint(action: string, input: any): any {
  if (action === "reserve") {
    const dir = mkdtempSync(join(tmpdir(), "pi-teleport-"));
    return { dir, socket: join(dir, "return.sock") };
  }
  if (action === "stage") return stageArrival({ ...input, dormantSource: undefined });
  if (action === "process") return runHerdr(input.location, ["pane", "process-info", "--pane", input.location.paneId]).process_info;
  if (action === "output") return { output: readHerdrPane(input.location, input.location.paneId) };
  if (action === "failure") {
    const receipt = join(input.dir, "exited.json");
    return { error: existsSync(receipt) ? JSON.parse(readFileSync(receipt, "utf8")).error : undefined };
  }
  if (action === "archive-read") return readArchiveChunk(input.sessionFile, input.offset);
  if (action === "archive-write") { writeArchiveChunk(input.prepared.sessionFile, input.offset, input.chunk); return { written: true }; }
  if (action === "commit") { commitArrival(input); return { committed: true }; }
  if (action === "abort") { abortArrival(input); return { aborted: true }; }
  if (action === "status") return { committed: existsSync(join(input.dir, "committed.json")) };
  if (action === "ownership-status") return ownershipStatus(input.dir);
  if (action === "alive") return { live: destinationAlive(input.location, input.pid) };
  if (action === "lookup") {
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(input.sessionId) || !/^[a-f0-9-]+$/.test(input.operationId)) throw new Error("Invalid handoff receipt identity.");
    const path = join(agentDirectory(), "teleport", input.sessionId, "arrivals", input.operationId, "prepared.json");
    return { prepared: existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined };
  }
  if (action === "reset-socket") {
    if (dirname(input.socket) !== input.dir || !input.dir.startsWith(join(tmpdir(), "pi-teleport-"))) throw new Error("Unowned Teleport socket directory.");
    if (existsSync(input.socket)) {
      if (!lstatSync(input.socket).isSocket()) throw new Error("The return socket was replaced; refusing to remove it.");
      rmSync(input.socket);
    }
    return { reset: true };
  }
  if (action === "cleanup-socket") {
    // The random directory was returned by reserve, not selected by a user path.
    if (dirname(input.socket) !== input.dir || !input.dir.startsWith(join(tmpdir(), "pi-teleport-"))) throw new Error("Unowned Teleport socket directory.");
    rmSync(input.dir, { recursive: true, force: true });
    return { removed: true };
  }
  throw new Error("Unknown Teleport endpoint operation.");
}

/** SSH must not block the controller: staging may call back for App UI. */
function remoteEndpoint<T = any>(move: RemoteMove, action: string, input: unknown): Promise<T> {
  return new Promise((resolve, reject) => {
    const config = JSON.stringify({ agentDir: move.remoteAgentDir, worker: move.remoteWorker, action });
    const program = `const cfg=${config}; const result=require('node:child_process').spawnSync(process.execPath,['--experimental-strip-types',cfg.worker,'endpoint',cfg.action],{env:{...process.env,PI_CODING_AGENT_DIR:cfg.agentDir},stdio:'inherit'}); if(result.error){console.error(result.error);process.exitCode=1}else process.exitCode=result.status??1;`;
    const child = execFile("ssh", [...sshOptions, move.host, remoteNodeCommand(program)], {
      encoding: "utf8", maxBuffer: MAX_PACKET,
    }, (error, output) => {
      if (error && !output.trim()) { reject(new UnknownRemoteOutcome(`Remote ${action} outcome is unconfirmed. Inspect the handoff receipt before retrying.`)); return; }
      let result: any;
      try { result = JSON.parse(output); }
      catch { reject(new UnknownRemoteOutcome(`Remote ${action} returned an unrecognized receipt. Inspect the handoff before retrying.`)); return; }
      if (result.ok === false && typeof result.error === "string") { reject(result.uncertain ? new UnknownRemoteOutcome(result.error) : new Error(result.error)); return; }
      if (result.ok !== true) { reject(new UnknownRemoteOutcome(`Remote ${action} receipt is unconfirmed.`)); return; }
      resolve(result.result);
    });
    child.stdin!.on("error", () => {}); // The callback classifies a lost transport, including early stdin closure.
    child.stdin!.end(JSON.stringify(input));
  });
}

/** An empty busy snapshot means process observation failed, not that another process owns the pane. */
export function assertReadyProcess(info: { shell_owns_foreground?: boolean; foreground_processes?: Array<{ pid: number; cwd?: string; argv?: string[] }> }, pid: number, cwd: string, sessionFile: string): void {
  if (!info?.foreground_processes?.length) throw new UnknownRemoteOutcome("Destination process observation is unavailable; its handoff remains pending.");
  if (!hasSessionProcess(info.foreground_processes, pid, cwd, sessionFile)) {
    const observed = info.foreground_processes.find((item) => item.pid === pid);
    const detail = observed ? `PID ${pid} was observed, but its directory or session did not match` : `PID ${pid} was not among the observed processes`;
    throw new Error(`The expected destination Pi is not running in its owned Herdr pane: ${detail}.`);
  }
}
/** Listen locally without requiring Unix-domain socket support on Windows. */
export async function listenController(server: Server, directory: string, platform: NodeJS.Platform = process.platform): Promise<string> {
  const path = join(directory, "controller.sock");
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    if (platform === "win32") server.listen(0, "127.0.0.1", resolve);
    else server.listen(path, resolve);
  });
  if (platform !== "win32") return path;
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Controller did not bind a loopback port.");
  return `tcp://127.0.0.1:${address.port}`;
}
/** Keep an authenticated Unix-socket return bridge alive after the source Pi exits. */
async function controller(config: string): Promise<void> {
  const move = JSON.parse(readFileSync(config, "utf8")) as RemoteMove;
  process.env.PI_CODING_AGENT_DIR = dirname(dirname(move.stateDir));
  const receipt = join(dirname(config), "result.json");
  const localDir = mkdtempSync(join(tmpdir(), "pi-teleport-"));
  let localSocket = "";
  const token = randomBytes(32).toString("hex");
  let tunnel: ChildProcess | undefined;
  let reservation: { dir: string; socket: string } | undefined;
  let outward: Prepared | undefined;
  let stageAttempted = false;
  let committed = false;
  let returning = false;
  let pending: { expected: ReadyIdentity; resolve: () => void; reject: (error: Error) => void; remote: boolean } | undefined;
  let releasePrepared!: () => void;
  const preparation = new Promise<void>((resolve) => { releasePrepared = resolve; });
  const accepted = new Map<string, { expected: ReadyIdentity; remote: boolean }>();
  let closed = false;
  let reconnects = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let destinationWatch: ReturnType<typeof setInterval> | undefined;
  let checkingDestination = false;
  const readyPids = new Map<string, number>();
  async function awaitOwnership(arrival: Prepared, binding: import("./remote.ts").HelperBinding | undefined, remote: boolean): Promise<void> {
    if (!binding) return;
    await confirmHelperOwnership(identity(arrival), binding.operationId, readyPids.get(arrival.operationId), async () =>
      remote
        ? remoteEndpoint<OwnershipObservation>(move, "ownership-status", arrival)
        : ownershipStatus(arrival.dir),
    );
  }
  const server = createServer((socket) => {
    let content = "";
    let received = false;
    socket.setEncoding("utf8");
    socket.on("error", () => {});
    socket.on("data", (chunk: string) => {
      content += chunk;
      if (Buffer.byteLength(content) > MAX_PACKET) { socket.destroy(); return; }
      if (received || !content.includes("\n")) return;
      received = true;
      void dispatch(socket, content.slice(0, content.indexOf("\n")));
    });
  });
  async function dispatch(socket: Socket, content: string): Promise<void> {
    try {
      const packet = JSON.parse(content);
      if (typeof packet.token !== "string" || packet.token.length !== token.length || !timingSafeEqual(Buffer.from(packet.token), Buffer.from(token))) throw new Error("Unauthenticated Teleport callback.");
      if (packet.action === "probe") { socket.end(`${JSON.stringify({ ok: true })}\n`); return; }
      if (packet.action === "app") {
        const result = runAppProxy(move.herdr, move.machine, packet.args);
        socket.end(`${JSON.stringify({ ok: true, result })}\n`);
        return;
      }
      if (packet.action === "app-retired") {
        if (move.herdr.backend !== "app" || packet.operationId !== move.id) throw new Error("No matching App route is retiring.");
        socket.end(`${JSON.stringify({ ok: true })}\n`);
        if (committed && returning) setTimeout(cleanup, 250);
        return;
      }
      // An asynchronous SSH stage may launch Pi before its prepared receipt arrives.
      if ((packet.action === "ready" || packet.action === "failed") && packet.operationId === move.id && stageAttempted && !pending && !accepted.has(move.id)) await preparation;
      if (packet.action === "failed") {
        // The destination Pi reports why it cannot continue, before it exits.
        if (!pending || packet.operationId !== pending.expected.operationId || typeof packet.error !== "string") throw new Error("No matching Teleport arrival is awaiting readiness.");
        pending.reject(new Error(`Destination Pi cannot continue this session: ${packet.error} The source is retained.`));
        socket.end(`${JSON.stringify({ ok: true })}\n`);
        return;
      }
      if (packet.action === "ready") {
        const arrival = pending?.expected.operationId === packet.operationId ? pending : accepted.get(packet.operationId);
        if (!arrival) throw new Error("No Teleport arrival is awaiting readiness.");
        try {
          validateReady(arrival.expected, packet);
          let info;
          try { info = await paneProcess(arrival.expected.paneId, arrival.remote); }
          catch { throw new UnknownRemoteOutcome("Destination process observation is unavailable; its handoff remains pending."); }
          assertReadyProcess(info, packet.pid, arrival.expected.cwd, arrival.expected.sessionFile);
          readyPids.set(packet.operationId, packet.pid);
          if (arrival === pending) pending.resolve();
          socket.end(`${JSON.stringify({ ok: true })}\n`);
        } catch (error) {
          if (!(error instanceof UnknownRemoteOutcome) && arrival === pending) pending.reject(error as Error);
          throw error;
        }
        return;
      }
      if (packet.action !== "return" || packet.operationId !== move.id || !committed || returning) throw new Error("The return route is not available for this operation.");
      if (move.desktop && (!outward || !Number.isSafeInteger(packet.sourcePid) || packet.sourcePid <= 0 || packet.cwd !== outward.cwd)) throw new Error("The returning desktop source identity is invalid.");
      returning = true;
      let arrival: Prepared | undefined;
      try {
        relocateSession(packet.sessionText, move.sessionId, move.sourceCwd);
        const remoteState = packet.state as TeleportState;
        const state = structuredClone(move.state);
        state.history = remoteState.history;
        state.resources = mergeMachineResources(move.state.resources, remoteState.resources, move.host);
        const input: Arrival = {
          operationId: randomUUID(), sessionId: move.sessionId, sessionText: packet.sessionText, path: move.sourceCwd, sessionName: packet.sessionName,
          state, connection: returnConnection(move.herdr), callback: { socket: localSocket, token }, fingerprint: move.fingerprint,
          dormantSource: { operationId: move.id, sessionFile: move.sourceSession, cwd: move.sourceCwd, snapshot: move.sessionText },
          from: qualifyLocation(packet.cwd, move.host), to: qualifyLocation(move.sourceCwd, state.machine), execution: packet.execution, expectedModel: packet.expectedModel, piCommand: move.localCommand,
          placement: packet.placement, helperBinding: packet.helperBinding,
          sourcePlatform: packet.sourcePlatform, sourceBashHidden: packet.sourceBashHidden === true,
        };
        arrival = stageArrival(input);
        await awaitReady(arrival, false);
        const { sessionFile } = arrival;
        await carryArchive(
          (offset) => remoteEndpoint<ArchiveChunk | null>(move, "archive-read", { sessionFile: packet.sessionFile, offset }),
          (offset, chunk) => writeArchiveChunk(sessionFile, offset, chunk),
        );
        if (existsSync(move.sourceSession) && readFileSync(move.sourceSession, "utf8") !== move.sessionText) throw new UnknownRemoteOutcome("The retained source changed while returning. Inspect both sessions before activating a replacement.");
        commitArrival(arrival);
        await awaitOwnership(arrival, input.helperBinding, false);
        if (existsSync(move.sourceSession)) {
          try {
            const source = runHerdr(move.herdr, ["pane", "process-info", "--pane", move.herdr.paneId]).process_info;
            if (hasSessionProcess(source?.foreground_processes, move.sourcePid, move.sourceCwd, move.sourceSession)) {
              preserveHerdrSourceWorkspace(move.herdr, move.sourceCwd);
              runHerdr(move.herdr, ["pane", "close", move.herdr.paneId]);
              const deadline = Date.now() + 5_000;
              while (Date.now() < deadline) {
                try { process.kill(move.sourcePid, 0); }
                catch (error) {
                  if ((error as NodeJS.ErrnoException).code === "ESRCH") rmSync(move.sourceSession, { force: true });
                  break;
                }
                await new Promise((resolve) => setTimeout(resolve, 100));
              }
            }
          } catch (error) { console.error(`Returned destination is running; retained source cleanup needs inspection: ${String(error)}`); }
        }
        finishReturn(socket, input.to, packet.sourcePid);
      } catch (error) {
        if (arrival && existsSync(join(arrival.dir, "committed.json"))) {
          if (packet.helperBinding) throw new UnknownRemoteOutcome("Return committed but ownership acknowledgement is unconfirmed. Keep the source idle and inspect the destination.");
          finishReturn(socket, qualifyLocation(move.sourceCwd, move.state.machine), packet.sourcePid, "Return committed; cleanup needs inspection.");
          return;
        }
        returning = false;
        if (arrival) {
          try { abortArrival(arrival); }
          catch { throw new UnknownRemoteOutcome("Return preparation cleanup is unconfirmed. Keep the remote source idle and inspect the recorded local arrival."); }
        }
        throw error;
      }
    } catch (error) { socket.end(`${JSON.stringify({ ok: false, uncertain: error instanceof UnknownRemoteOutcome, error: error instanceof Error ? error.message : String(error) })}\n`); }
  }
  function finishReturn(socket: Socket, destination: string, sourcePid: number, warning?: string): void {
    socket.end(`${JSON.stringify({ ok: true, destination, ...(warning ? { warning } : {}), ...(move.desktop ? { cleanupScheduled: true } : {}) })}\n`);
    if (move.desktop) {
      const source: AppSourceCleanup = { context: outward!.location, sourcePid, cwd: outward!.cwd, sessionFile: outward!.sessionFile };
      setTimeout(() => {
        void remoteEndpoint(move, "retire-desktop", source).then(() => {
          save(join(dirname(config), "return-cleanup.json"), { ok: true });
          cleanup();
        }, (error) => {
          save(join(dirname(config), "return-cleanup.json"), { ok: false, error: String(error) });
          console.error(`Returned desktop source cleanup needs inspection: ${String(error)}`);
        });
      }, 1_000);
    } else if (move.herdr.backend !== "app") setTimeout(cleanup, 1_000);
  }
  async function paneProcess(paneId: string, remote: boolean): Promise<any> {
    if (remote && move.herdr.backend === "app") return remoteEndpoint(move, "process", { location: outward!.location });
    return remote
      ? JSON.parse(execFileSync("herdr", ["--machine", move.machine, "pane", "process-info", "--pane", paneId], { encoding: "utf8", timeout: 15_000 })).result?.process_info
      : runHerdr(move.herdr, ["pane", "process-info", "--pane", paneId]).process_info;
  }
  /** Wait for startup without a deadline; only confirmed failure permits rollback. */
  async function awaitReady(arrival: Prepared, remote: boolean): Promise<void> {
    const watch = watchArrival({
      failure: async () => remote
        ? (await remoteEndpoint<{ error?: string }>(move, "failure", arrival)).error
        : endpoint("failure", arrival).error,
      observe: () => paneProcess(arrival.location.paneId, remote),
      output: async () => remote && move.herdr.backend === "app"
        ? (await remoteEndpoint<{ output?: string }>(move, "output", arrival)).output
        : readHerdrPane(arrival.location, arrival.location.paneId, remote ? move.machine : undefined),
    });
    pending = { expected: identity(arrival), remote, resolve: watch.resolve, reject: watch.reject };
    if (remote) releasePrepared();
    try {
      await watch.ready;
      accepted.set(arrival.operationId, { expected: identity(arrival), remote });
    } finally { pending = undefined; }
  }
  function reconnectTunnel(): void {
    if (closed || reconnectTimer) return;
    save(join(dirname(config), "channel.json"), { phase: "disconnected", attempts: reconnects, localSocket, reservation, host: move.host });
    if (reconnects >= 3) return; // Keep the narrow controller alive for an inspected manual reconnection.
    reconnects += 1;
    reconnectTimer = setTimeout(async () => {
      reconnectTimer = undefined;
      if (closed) return;
      try {
        if (move.remotePlatform !== "win32") await remoteEndpoint(move, "reset-socket", reservation);
        await startTunnel();
      } catch (error) { console.error(`Return channel reconnection failed: ${String(error)}`); reconnectTunnel(); }
    }, reconnects * 1_000);
  }
  async function startTunnel(): Promise<void> {
    const windows = move.remotePlatform === "win32";
    if (!windows && !reservation) throw new Error("No owned remote return socket was reserved.");
    const previousPort = windows && reservation ? Number(reservation.socket.slice("tcp://127.0.0.1:".length)) : 0;
    const dynamic = windows && !previousPort;
    const listen = windows ? `127.0.0.1:${previousPort}` : reservation!.socket;
    const target = localSocket.startsWith("tcp://") ? localSocket.slice("tcp://".length) : localSocket;
    const transport = spawn("ssh", [...sshOptions, "-v", "-o", "ExitOnForwardFailure=yes", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3", "-N", "-R", `${listen}:${target}`, move.host], { stdio: ["ignore", "ignore", "pipe"] });
    tunnel = transport;
    transport.once("error", (error) => { console.error(`Teleport return channel unavailable: ${error.message}`); });
    transport.once("close", () => {
      if (closed || transport !== tunnel) return;
      // Channel loss does not establish that the destination failed to start.
      reconnectTunnel();
    });
    const port = await waitForForward(transport, dynamic);
    if (dynamic) reservation = { dir: "", socket: `tcp://127.0.0.1:${port}` };
  }
  /**
   * The controller exists for the destination: its return route and, for App, its UI proxy. Once the
   * destination Pi exits or its terminal ends, nothing can use them, so this terminal exits too.
   * An unreachable destination proves nothing and keeps the route.
   */
  function watchDestination(): void {
    const pid = outward && readyPids.get(outward.operationId);
    if (move.herdr.backend !== "app" || !outward || !pid) return;
    const destination = outward;
    destinationWatch = setInterval(() => {
      if (closed || returning || checkingDestination) return;
      checkingDestination = true;
      remoteEndpoint<{ live?: boolean }>(move, "alive", { location: destination.location, pid }).then((result) => {
        if (result.live !== false || closed || returning) return;
        save(join(dirname(config), "destination-ended.json"), { at: Date.now(), paneId: destination.location.paneId });
        cleanup();
      }, () => { /* Keep the route while the destination cannot be observed. */ }).finally(() => { checkingDestination = false; });
    }, DESTINATION_CHECK_MS);
  }
  function cleanup(): void {
    if (closed) return;
    closed = true;
    releasePrepared();
    if (destinationWatch) clearInterval(destinationWatch);
    if (reconnectTimer) clearTimeout(reconnectTimer);
    server.close();
    tunnel?.kill("SIGTERM");
    if (reservation && move.remotePlatform !== "win32") {
      void remoteEndpoint(move, "cleanup-socket", reservation).catch((error) => console.error(String(error)));
    }
    rmSync(localDir, { recursive: true, force: true });
  }
  try {
    localSocket = await listenController(server, localDir);
    if (move.remotePlatform !== "win32") reservation = await remoteEndpoint<{ dir: string; socket: string }>(move, "reserve", {});
    await startTunnel();
    if (!reservation) throw new Error("SSH did not reserve a return channel.");
    const source = qualifyLocation(move.sourceCwd, move.state.machine);
    const target = qualifyLocation(move.path, move.host);
    const state = structuredClone(move.state);
    state.machine = move.host;
    state.returnRoute = { socket: reservation.socket, token, operationId: move.id, previous: source, ...(move.desktop ? { desktop: true } : {}) };
    stageAttempted = true;
    const remoteConnection = move.herdr.backend === "app"
      ? move.desktop
        ? { ...move.remoteCore, ...connection(move.remoteSession), backend: "app" as const }
        : { ...move.remoteCore, ...connection(move.remoteSession), backend: "app" as const, appMachine: move.machine, appRoute: { socket: reservation.socket, token, operationId: move.id } }
      : connection(move.remoteSession);
    outward = await remoteEndpoint<Prepared>(move, "stage", {
      operationId: move.id, sessionId: move.sessionId, sessionText: move.sessionText, path: move.path, sessionName: move.sessionName, sourcePlatform: process.platform, sourceBashHidden: move.sourceBashHidden,
      state, execution: move.execution, expectedModel: move.expectedModel, connection: remoteConnection, piCommand: move.remoteCommand, callback: { socket: reservation.socket, token }, fingerprint: move.fingerprint, sourceRevision: runtimeRevision(), from: source, to: target,
      placement: move.placement, helperBinding: move.helperBinding,
    } satisfies Arrival);
    save(join(dirname(config), "destination.json"), outward);
    await awaitReady(outward, true);
    // The destination waits for the commit, so its history is complete before its first turn.
    const prepared = outward;
    await carryArchive(
      (offset) => readArchiveChunk(move.sourceSession, offset),
      (offset, chunk) => remoteEndpoint(move, "archive-write", { prepared, offset, chunk }),
    );
    try {
      await remoteEndpoint(move, "commit", outward);
      committed = true;
    } catch (error) {
      try { committed = (await remoteEndpoint(move, "status", outward)).committed === true; }
      catch {
        save(receipt, { ok: false, uncertain: true, error: "Remote commit outcome is unknown. Keep this source idle and inspect the destination before retrying." });
        // Keep the authenticated return bridge available if commit reached the destination.
        committed = true;
        return;
      }
      if (!committed) throw error;
    }
    await awaitOwnership(outward, move.helperBinding, true);
    const localState = readState(move.stateDir);
    delete localState.pendingRemote;
    localState.active = { cwd: target, sessionFile: outward.sessionFile, herdr: outward.location };
    localState.history.push({ from: source, to: target, at: Date.now(), status: "completed", fromHerdr: move.herdr, toHerdr: outward.location });
    writeState(move.stateDir, localState);
    save(receipt, { ok: true, destination: target, versions: { source: move.localVersion, destination: move.remoteVersion } });
    watchDestination();
  } catch (error) {
    if (committed) {
      save(receipt, move.helperBinding
        ? { ok: false, uncertain: true, error: `Destination committed; helper ownership needs inspection: ${String(error)}` }
        : { ok: true, destination: qualifyLocation(move.path, move.host), warning: `Destination committed; local receipt update needs inspection: ${String(error)}` });
      return;
    }
    let failure = error;
    if (!outward && stageAttempted && error instanceof UnknownRemoteOutcome) {
      try { outward = (await remoteEndpoint(move, "lookup", { sessionId: move.sessionId, operationId: move.id })).prepared; }
      catch { /* The deterministic receipt remains an explicit inspection target. */ }
    }
    if (outward) {
      try {
        await remoteEndpoint(move, "abort", outward);
        failure = new Error(`Remote move did not commit; its prepared destination was closed. ${String(error)}`);
      } catch { failure = new UnknownRemoteOutcome("Prepared destination cleanup is unconfirmed. Inspect the saved destination receipt and Herdr pane before retrying."); }
    }
    save(receipt, { ok: false, uncertain: failure instanceof UnknownRemoteOutcome, error: failure instanceof Error ? failure.message : String(failure) });
    cleanup();
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === "app-request") {
    try {
      const content = readFileSync(0, "utf8");
      if (Buffer.byteLength(content) > MAX_PACKET) throw new Error("App UI request exceeds its limit.");
      const input = JSON.parse(content);
      requestController(input.route, { action: "app", args: input.args }).then(
        (result) => process.stdout.write(JSON.stringify(result)),
        (error) => { process.stdout.write(JSON.stringify({ ok: false, uncertain: error instanceof UnknownRemoteOutcome, error: String(error) })); process.exitCode = 1; },
      );
    } catch (error) { process.stdout.write(JSON.stringify({ ok: false, error: String(error) })); process.exitCode = 1; }
  } else if (process.argv[2] === "endpoint") {
    try {
      const content = readFileSync(0, "utf8");
      if (Buffer.byteLength(content) > MAX_PACKET) throw new Error("Teleport transfer exceeds 64 MiB.");
      const input = JSON.parse(content);
      if (process.argv[3] === "retire-desktop") {
        retireDesktopSource(input).then(
          () => process.stdout.write(JSON.stringify({ ok: true, result: { retired: true } })),
          (error) => { process.stdout.write(JSON.stringify({ ok: false, error: String(error) })); process.exitCode = 1; },
        );
      } else {
        const result = endpoint(process.argv[3], input);
        process.stdout.write(JSON.stringify({ ok: true, result }));
      }
    } catch (error) { process.stdout.write(JSON.stringify({ ok: false, uncertain: error instanceof UnknownRemoteOutcome, error: error instanceof Error ? error.message : String(error) })); process.exitCode = 1; }
  } else if (process.argv[2] === "cleanup-session") {
    const config = process.argv[3];
    const input = JSON.parse(readFileSync(config, "utf8")) as SessionCleanup;
    retireSessionFile(input).then(
      () => save(join(dirname(config), "result.json"), { ok: true }),
      (error) => { save(join(dirname(config), "result.json"), { ok: false, error: String(error) }); console.error(error); process.exitCode = 1; },
    );
  } else if (process.argv[2] === "cleanup-app") {
    const config = process.argv[3];
    const input = JSON.parse(readFileSync(config, "utf8")) as AppSourceCleanup;
    setTimeout(() => {
      retireAppSource(input).then(
        () => save(join(dirname(config), "result.json"), { ok: true }),
        (error) => { save(join(dirname(config), "result.json"), { ok: false, error: String(error) }); console.error(error); process.exitCode = 1; },
      );
    }, 250);
  } else if (process.argv[2] === "controller") {
    controller(process.argv[3]).catch((error) => { console.error(error); process.exitCode = 1; });
  }
}
