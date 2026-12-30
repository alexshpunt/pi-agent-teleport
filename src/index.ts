import { randomUUID } from "node:crypto";
import { placeArchive, removeMovedSession, removeSessionCopy } from "./archive.ts";
import { brokerContext, brokerRequest, createBrokerRecord, readBrokerRecord, type BrokerRecord, type BrokerRestartReply } from "./broker.ts";
import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { SessionManager, SettingsManager, VERSION, type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Text } from "@earendil-works/pi-tui";
import { ownsExecution, registerTeleportOutput, type TeleportExecution, type TeleportOutcome } from "./output.ts";
import { createManagedWorktree, preserveHerdrSourceWorkspace, readState, reconcileState, removeManagedWorktree, syncDirectory, writeState, type ArrivalPlacement, type Resource } from "./core.ts";
import { appConnection, assertHerdrContext, getHerdrContext, powershellCommand, powershellQuote, runCore, type HerdrContext } from "./herdr.ts";
import { preflightSession, writeReadiness } from "./readiness.ts";
import { folderReport, processToken, quitReport, writeFolderReport } from "./folder-report.ts";
import { appPlacement, assertAppHost } from "./app.ts";
import { StringEnum } from "./string-enum.ts";
import { UnknownRemoteOutcome, agentDirectory, controllerAnswers, ownershipReceiptName, type OwnershipReceipt, piCommand, type ModelIdentity, confirmArrival, extensionFile, parseTarget, probeRemote, qualifyLocation, remoteMachine, requestController, runtimeFingerprint, runtimeRevision, shellQuote as quote, startAppSourceCleanup, startRemoteMove, startSessionCleanup, workerFile } from "./remote.ts";

/** Restore the destination's default local shell when the source could not expose it. */
export function arrivalTools(source: string, destination: string, active: string[], available: Array<{ name: string; exposure?: string }>, settings: NonNullable<Parameters<typeof SettingsManager.inMemory>[0]>, sourceBashHidden = false): string[] {
  if (source !== "win32" || destination === "win32" || !sourceBashHidden) return active;
  const defaults = SettingsManager.inMemory(settings).getDefaultTools();
  if ((defaults && !defaults.includes("bash")) || active.includes("bash") || !available.some((tool) => tool.name === "bash" && tool.exposure !== "hidden")) return active;
  return [...active, "bash"];
}
function dataDir(sessionId: string): string { return join(process.env.PI_CODING_AGENT_DIR ?? join(process.env.HOME ?? homedir(), ".pi", "agent"), "teleport", sessionId); }
function serialize(ctx: ExtensionContext, target: string): { source: string; destination: string } {
  const source = ctx.sessionManager.getSessionFile();
  const header = ctx.sessionManager.getHeader();
  if (!source || !header) throw new Error("Teleport requires a persisted Pi session.");
  if (!existsSync(target)) throw new Error(`Directory does not exist: ${target}`);
  const manager = SessionManager.create(target, undefined, { id: header.id });
  const destination = manager.getSessionFile();
  if (!destination) throw new Error("Pi did not create a destination session.");
  const nextHeader = { ...structuredClone(header), cwd: target };
  // Newer Pi versions (1.8) no longer create a folder's session directory when a session manager
  // is created, and a folder where Pi never ran, such as a new worktree, has none.
  mkdirSync(dirname(destination), { recursive: true });
  writeFileSync(destination, `${[nextHeader, ...structuredClone(ctx.sessionManager.getEntries())].map((entry) => JSON.stringify(entry)).join("\n")}\n`, { flag: "wx" });
  // A destination session is kept only with its history.
  try { placeArchive(source, destination); }
  catch (error) { rmSync(destination, { force: true }); throw error; }
  return { source, destination };
}
function syncSession(path: string): void {
  const file = openSync(path, "r");
  try { fsyncSync(file); } finally { closeSync(file); }
  let directory = dirname(path);
  while (true) {
    syncDirectory(directory);
    const parent = dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
}
/** Build the detached command that closes only the source pane and waits for exit. */
export function buildSourcePaneCleanup(paneId: string, sourcePid: number, _sessionFile: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === "win32") return [
    "Start-Sleep -Milliseconds 250",
    `& herdr pane close ${powershellQuote(paneId)} *> $null`,
    `for ($i = 0; $i -lt 50 -and (Get-Process -Id ${sourcePid} -ErrorAction SilentlyContinue); $i++) { Start-Sleep -Milliseconds 100 }`,
  ].join("\n");
  return [
    "sleep 0.25",
    `herdr pane close ${quote(paneId)} >/dev/null 2>&1 || true`,
    "i=0",
    `while kill -0 ${sourcePid} 2>/dev/null && [ "$i" -lt 50 ]; do i=$((i + 1)); sleep 0.1; done`,
  ].join("; ");
}

/** Where the source agent sits in Herdr App, mirrored at the destination; a failed lookup only loses the names. */
function sourcePlacement(context: HerdrContext): ArrivalPlacement | undefined {
  try { return appPlacement(context); }
  catch { return undefined; }
}

/** Describe a removed worktree using human-facing identifiers. */
export function formatRemovedWorktree(resource: Resource): string {
  return `Removed worktree ${qualifyLocation(resource.path, resource.machine)}\nBranch: ${resource.branch}`;
}

async function scheduleSourceCleanup(pi: ExtensionAPI, context: HerdrContext, cwd: string, sessionFile: string, stateDir: string, retireRoute?: import("./bridge.ts").AppSourceCleanup["retireRoute"]): Promise<void> {
  preserveHerdrSourceWorkspace(context, cwd);
  if (context.backend === "app") return startAppSourceCleanup({ context, cwd, sessionFile, sourcePid: process.pid, retireRoute }, stateDir);
  const cleanup = buildSourcePaneCleanup(context.paneId, process.pid, sessionFile);
  const result = process.platform === "win32"
    // Start-Process owns a separate hidden window, so closing the source pane cannot kill cleanup.
    ? await pi.exec("powershell.exe", ["-NoLogo", "-NoProfile", "-Command", `$ErrorActionPreference = 'Stop'; Start-Process -FilePath powershell.exe -WindowStyle Hidden -ArgumentList ${powershellQuote(powershellCommand(cleanup).slice("powershell.exe ".length))}`], { timeout: 5_000 })
    : await pi.exec("sh", ["-lc", `if command -v setsid >/dev/null 2>&1; then setsid sh -c ${quote(cleanup)} >/dev/null 2>&1 < /dev/null & else nohup sh -c ${quote(cleanup)} >/dev/null 2>&1 < /dev/null & fi`], { timeout: 5_000 });
  if (result.code !== 0) throw new Error(result.stderr || result.stdout || 'Failed to schedule source cleanup.');
}

export default function teleport(pi: ExtensionAPI) {
  type OwnershipAPI = { version: 1; command(action: "prepare" | "abort" | "arrive", args: { operationId: string; token?: string }): Promise<{ root: string; token?: string } | null> };
  function ownershipAPI(): OwnershipAPI | undefined {
    let api: OwnershipAPI | undefined;
    pi.events.emit("herdr:teleport-ownership", { provide(value: OwnershipAPI) { if (value?.version === 1) api = value; } });
    return api;
  }
  async function prepareOwnership(operationId: string, session: string, context: HerdrContext, enabled: boolean) {
    if (!enabled) return undefined;
    const api = ownershipAPI();
    if (!api) {
      let terminal: any;
      try { terminal = runCore(context, ["get", context.paneId, "--json"]); }
      catch { throw new UnknownRemoteOutcome("Cannot verify helper ownership without the Herdr provider. Keep this session idle and inspect it before retrying."); }
      if (terminal.labels?.["herdr.helper-owner"] !== undefined || terminal.labels?.["herdr.helper-root"] !== undefined) throw new UnknownRemoteOutcome("The helper ownership provider is unavailable. Keep this session idle and restore the Herdr integration before retrying.");
      return undefined;
    }
    let result: { root: string; token?: string } | null;
    try { result = await api.command("prepare", { operationId }); }
    catch (error) { throw new UnknownRemoteOutcome(`Helper ownership preparation is unconfirmed: ${String(error)}`); }
    if (result === null) return undefined;
    if (typeof result?.root !== "string" || !result.root || typeof result.token !== "string" || !result.token) throw new UnknownRemoteOutcome("Helper ownership preparation returned an invalid result. Inspect the source before retrying.");
    return { root: result.root, session, operationId, token: result.token };
  }
  async function abortOwnership(binding: import("./remote.ts").HelperBinding | undefined): Promise<void> {
    if (!binding) return;
    const api = ownershipAPI();
    if (!api) throw new UnknownRemoteOutcome("Helper ownership provider disappeared; inspect the source before retrying.");
    try { await api.command("abort", { operationId: binding.operationId }); }
    catch (error) { throw new UnknownRemoteOutcome(`Helper ownership rollback is unconfirmed: ${String(error)}`); }
  }
  const implementation = runtimeFingerprint();
  const publishOutcome = registerTeleportOutput(pi);
  const executions = new Map<string, TeleportExecution>();
  const renderedMoves = new WeakMap<Text, { cwd: string; source: string }>();
  pi.on("tool_execution_start", (event, ctx) => {
    const parent = event.parentToolCallId ? executions.get(event.parentToolCallId) : undefined;
    const currentSession = ctx.sessionManager.getSessionId();
    executions.set(event.toolCallId, {
      sessionId: currentSession, toolCallId: event.toolCallId,
      parentToolCallId: event.parentToolCallId ? (parent?.sessionId === currentSession ? parent.parentToolCallId : undefined) : event.toolCallId,
    });
  });
  pi.on("tool_execution_end", (event) => { executions.delete(event.toolCallId); });
  if (process.env.PI_TELEPORT_PROBE) {
    process.stdout.write(`PI_TELEPORT_PROBE:${process.env.PI_TELEPORT_PROBE}:${JSON.stringify({ fingerprint: implementation, worker: workerFile, agentDir: agentDirectory(), version: VERSION, revision: runtimeRevision(), command: piCommand(), core: appConnection(), platform: process.platform })}\n`);
  }
  let sessionId = "unknown";
  let reportGeneration = 0;
  let reportRetry: NodeJS.Timeout | undefined;
  /** The process token the terminal's core issued, for the handoff on quit. */
  let reportToken: string | undefined;
  let dir = dataDir(sessionId);
  const notify = (ctx: ExtensionCommandContext, text: string, level: "info" | "error" = "info") => ctx.ui.notify(text, level);

  function snapshot(ctx: ExtensionCommandContext): { source: string; sessionText: string } {
    const source = ctx.sessionManager.getSessionFile();
    const header = ctx.sessionManager.getHeader();
    if (!source || !header) throw new Error("Teleport requires a persisted Pi session.");
    return { source, sessionText: `${[header, ...ctx.sessionManager.getEntries()].map((entry) => JSON.stringify(entry)).join("\n")}\n` };
  }

  /** Describe why this Pi process cannot continue a teleported session, or undefined when it can. */
  async function destinationProblem(ctx: ExtensionContext, expected?: ModelIdentity): Promise<string | undefined> {
    try {
      if (!expected?.provider || !expected.id) return "The source model identity is missing. Keep the source session and retry with a selected model.";
      if (!ctx.model || ctx.model.provider !== expected.provider || ctx.model.id !== expected.id) {
        const model = ctx.modelRegistry.find(expected.provider, expected.id);
        if (!model || !await pi.setModel(model)) return `The destination cannot restore ${expected.provider}/${expected.id}. Configure this exact model and its authentication there before retrying.`;
      }
      if (!expected.thinkingLevel) return "The source thinking level is missing.";
      if (pi.getThinkingLevel() !== expected.thinkingLevel) pi.setThinkingLevel(expected.thinkingLevel);
      if (pi.getThinkingLevel() !== expected.thinkingLevel) return `The destination cannot restore thinking level ${expected.thinkingLevel}.`;
      if (!ctx.model || ctx.model.provider !== expected.provider || ctx.model.id !== expected.id) return `The destination cannot restore ${expected.provider}/${expected.id}.`;
      const auth = await ctx.modelRegistry.getApiKeyAndHeaders(ctx.model);
      if (!auth.ok) return `Authentication is unavailable for ${ctx.model.provider}/${ctx.model.id} at the destination: ${auth.error}. Configure it there before retrying.`;
      const selected = pi.getAllTools().find((tool) => tool.name === "teleport");
      if (!selected?.sourceInfo?.path || realpathSync(selected.sourceInfo.path) !== realpathSync(extensionFile)) return "Another Teleport installation owns the active tool at the destination. Load only the current implementation and retry.";
    } catch (error) { return error instanceof Error ? error.message : String(error); }
  }

  function selectedModel(ctx: ExtensionContext): ModelIdentity {
    if (!ctx.model?.provider || !ctx.model.id) throw new Error("Select a model before teleporting; the source has not moved.");
    return { provider: ctx.model.provider, id: ctx.model.id, thinkingLevel: pi.getThinkingLevel() };
  }
  /** Start a separate Pi at the destination with a copy of this session; throw its exact failure. */
  async function checkDestination(ctx: ExtensionCommandContext, target: string): Promise<void> {
    ctx.ui.setStatus("teleport-check", `Teleport · checking that Pi starts in ${target}`);
    try { await preflightSession({ target, sessionText: snapshot(ctx).sessionText, expectedModel: selectedModel(ctx) }); }
    finally { ctx.ui.setStatus("teleport-check", undefined); }
  }

  async function retireSource(ctx: ExtensionCommandContext, source: string, context: HerdrContext, retireRoute?: import("./bridge.ts").AppSourceCleanup["retireRoute"]) {
    try { await startSessionCleanup(source, process.pid, ctx.cwd, dir, context); }
    catch (error) { notify(ctx, `Destination is running. Source session cleanup needs inspection: ${String(error)}`, "error"); }
    try { await scheduleSourceCleanup(pi, context, ctx.cwd, source, dir, retireRoute); }
    catch (error) { notify(ctx, `Destination is running. Could not close source pane ${context.paneId}: ${String(error)}`, "error"); }
    ctx.shutdown();
  }

  function assertRemoteAvailable(): void {
    if (process.env.PI_STEREO_SHARED_PANE === "1") {
      throw new Error("Switch this pane to TUI to move it to another machine.");
    }
  }

  async function jumpRemote(ctx: ExtensionCommandContext, requested: string, path: string, execution: TeleportExecution) {
    assertRemoteAvailable();
    let herdr = getHerdrContext();
    if (!herdr) throw new Error("Remote Teleport requires Herdr on both machines. Local moves still work without Herdr.");
    assertHerdrContext(herdr);
    const { source, sessionText } = snapshot(ctx);
    const { target: resolvedTarget, ...profile } = remoteMachine(requested, herdr);
    // A Herdr machine name resolves to its saved SSH target; SSH and recorded locations use the target.
    const host = resolvedTarget ?? requested;
    herdr = profile.sourceContext || herdr;
    if (herdr.backend === "app") assertAppHost(herdr);
    const placement = sourcePlacement(herdr);
    const remote = probeRemote(host, path, implementation);
    const id = randomUUID();
    const state = readState(dir);
    const expectedModel = selectedModel(ctx);
    const helperBinding = await prepareOwnership(id, sessionId, herdr, herdr.backend === "app" && !profile.desktop);
    const move = { id, host, path, ...profile, helperBinding, sourceCwd: ctx.cwd, sourceSession: source, sourcePid: process.pid, sessionText, sessionId, execution, sessionName: ctx.sessionManager.getSessionName(), state, stateDir: dir, herdr, fingerprint: implementation, remoteWorker: remote.worker, remoteAgentDir: remote.agentDir, localVersion: VERSION, remoteVersion: remote.version, localCommand: piCommand(), remoteCommand: remote.command, remoteCore: remote.core, remotePlatform: remote.platform, sourceBashHidden: pi.getAllTools().some((tool) => tool.name === "bash" && tool.exposure === "hidden"), expectedModel, placement };
    try {
      state.pendingRemote = { id, receipt: join(dir, "bridges", id, "result.json") };
      writeState(dir, state);
      // Keep the captured source state independent from the in-flight marker.
      delete move.state.pendingRemote;
      if (VERSION !== remote.version) notify(ctx, `Pi versions differ: ${VERSION} → ${remote.version}. Attempting the move without changing either installation.`);
      await startRemoteMove(move);
    } catch (error) {
      if (!(error instanceof UnknownRemoteOutcome)) {
        await abortOwnership(helperBinding);
        const current = readState(dir);
        delete current.pendingRemote;
        writeState(dir, current);
      }
      throw error;
    }
    await retireSource(ctx, source, herdr);
  }

  async function returnRemote(ctx: ExtensionCommandContext, execution: TeleportExecution) {
    assertRemoteAvailable();
    const state = readState(dir);
    if (!state.returnRoute) throw new Error("No remote return route is recorded.");
    const herdr = getHerdrContext();
    if (!herdr) throw new Error("Return through the native Herdr pane that owns this session.");
    // The controller exits once this destination's Pi has exited, so a restarted session has no route back.
    if (!await controllerAnswers(state.returnRoute)) throw new Error(`The return route to ${state.returnRoute.previous} does not answer: its controller on that machine has exited, for example because Pi restarted here, or its SSH connection is down. Nothing moved. Use jump to move this session.`);
    const { source, sessionText } = snapshot(ctx);
    const id = randomUUID();
    const expectedModel = selectedModel(ctx);
    const helperBinding = await prepareOwnership(id, sessionId, herdr, herdr.backend === "app" && !state.returnRoute.desktop);
    const requests = join(dir, "return-requests");
    const receipt = join(requests, `${id}.json`);
    let result: unknown;
    try {
      mkdirSync(requests, { recursive: true, mode: 0o700 });
      writeFileSync(receipt, JSON.stringify({ phase: "submitting", operationId: state.returnRoute.operationId }), { mode: 0o600, flag: "wx" });
      state.pendingRemote = { id, receipt };
      writeState(dir, state);
      result = await requestController(state.returnRoute, { action: "return", operationId: state.returnRoute.operationId, helperBinding, sessionText, sessionFile: source, execution, state, cwd: ctx.cwd, sourcePlatform: process.platform, sourceBashHidden: pi.getAllTools().some((tool) => tool.name === "bash" && tool.exposure === "hidden"), sourcePid: process.pid, expectedModel, sessionName: ctx.sessionManager.getSessionName(), placement: sourcePlacement(herdr) });
    } catch (error) {
      const uncertain = error instanceof UnknownRemoteOutcome;
      try { writeFileSync(receipt, JSON.stringify({ ok: false, uncertain, error: String(error) }), { mode: 0o600 }); } catch { /* The persisted pending marker still fences this source. */ }
      if (!uncertain) {
        await abortOwnership(helperBinding);
        const current = readState(dir);
        delete current.pendingRemote;
        writeState(dir, current);
      }
      throw error;
    }
    try { writeFileSync(receipt, JSON.stringify(result), { mode: 0o600 }); }
    catch { notify(ctx, "Return committed. Its local receipt could not be saved; continue only at the returned destination.", "error"); }
    if ((result as { cleanupScheduled?: boolean })?.cleanupScheduled === true) {
      try { await startSessionCleanup(source, process.pid, ctx.cwd, dir, herdr); }
      catch (error) { notify(ctx, `Return committed. Source session cleanup needs inspection: ${String(error)}`, "error"); }
    }
    if ((result as { cleanupScheduled?: boolean })?.cleanupScheduled === true) ctx.shutdown();
    else await retireSource(ctx, source, herdr, state.returnRoute);
  }
  type RestartRequest = { requestId: string; resultFile: string; beforeVersion: string; discardResult?: boolean };
  function writeRestartResult(request: RestartRequest, result: { ok: true; afterVersion: string } | { ok: false; error: string }): void {
    const temporary = `${request.resultFile}.${randomUUID()}.tmp`;
    writeFileSync(temporary, JSON.stringify({ requestId: request.requestId, beforeVersion: request.beforeVersion, ...result }), { mode: 0o600, flag: "wx" });
    renameSync(temporary, request.resultFile);
    syncDirectory(dirname(request.resultFile));
  }

  let restartContext: ExtensionContext | undefined;
  let restarting = false;
  pi.events.on("teleport:restart-api", (data) => {
    const event = data as { provide(api: { version: 1; restart(request: RestartRequest): Promise<void> }): void };
    event.provide({ version: 1, restart: async (request) => {
      if (restarting) throw new Error("A restart is already in progress.");
      const ctx = restartContext;
      if (!ctx || ctx.mode !== "rpc" || !brokerContext()) throw new Error("Restart requires an active broker-managed RPC session.");
      if (!request.requestId || !request.resultFile || !lstatSync(request.resultFile).isFile()) throw new Error("Restart requires a pre-created regular result file and request ID.");
      restarting = true;
      try { await restartInPlace(ctx, { ...request, beforeVersion: VERSION }); }
      catch (error) {
        restarting = false;
        throw error;
      }
    } });
  });

  async function restartInPlace(ctx: ExtensionContext, restart: RestartRequest): Promise<void> {
    const broker = brokerContext();
    if (!broker) throw new Error("Restart broker is unavailable.");
    const cwd = realpathSync(ctx.cwd);
    const expectedModel = selectedModel(ctx);
    const { source, destination } = serialize(ctx, cwd);
    syncSession(source);
    syncSession(destination);
    const id = randomUUID();
    const operation = createBrokerRecord(dir, { id, source: { cwd: ctx.cwd, session: source }, target: { cwd, session: destination } });
    let state = readState(dir);
    const previousTransition = state.transition;
    state.transition = { id, phase: "prepared", from: ctx.cwd, to: cwd, sourceSession: source, destinationSession: destination, startedAt: Date.now(), broker: { record: operation.path, restart, expectedModel } };
    const metadata = openSync(`${operation.path}.teleport.json`, "wx", 0o600);
    try { writeFileSync(metadata, JSON.stringify(state.transition)); fsyncSync(metadata); } finally { closeSync(metadata); }
    syncDirectory(dirname(operation.path));
    writeState(dir, state);
    let reply: BrokerRestartReply;
    try { reply = await brokerRequest(broker, { op: "restart", record: operation.path }); }
    catch (error) {
      ctx.ui.notify(`Restart outcome is unknown; inspect ${operation.path}: ${String(error)}`, "error");
      await new Promise<void>(() => {});
      return;
    }
    if (!reply.accepted) {
      removeSessionCopy(destination);
      state = readState(dir); state.transition = previousTransition; writeState(dir, state);
      throw new Error(reply.error || "The broker rejected restart.");
    }
    await new Promise<void>(() => {});
  }

  async function jump(ctx: ExtensionCommandContext, rawTarget: string, execution: TeleportExecution) {
    const sourceCwd = ctx.cwd;
    const currentState = readState(dir);
    const parsed = parseTarget(rawTarget, ctx.cwd, currentState.machine);
    if (parsed.host) { await jumpRemote(ctx, parsed.host, parsed.path, execution); return; }
    const target = realpathSync(parsed.path);
    const expectedModel = selectedModel(ctx);
    // In-process replacement disposes this session before the destination starts. Prove the destination starts first.
    await checkDestination(ctx, target);
    const { source, destination } = serialize(ctx, target);
    let state = readState(dir);
    const transitionId = randomUUID();
    const broker = ctx.mode === "rpc" ? brokerContext() : undefined;
    if (broker) {
      syncSession(source);
      syncSession(destination);
      const operation = createBrokerRecord(dir, { id: transitionId, source: { cwd: sourceCwd, session: source }, target: { cwd: target, session: destination } });
      const previousTransition = state.transition;
      state.transition = { id: transitionId, phase: "prepared", from: sourceCwd, to: target, sourceSession: source, destinationSession: destination, startedAt: Date.now(), broker: { record: operation.path, execution, expectedModel } };
      const metadata = openSync(`${operation.path}.teleport.json`, "wx", 0o600);
      try { writeFileSync(metadata, JSON.stringify(state.transition)); fsyncSync(metadata); } finally { closeSync(metadata); }
      syncDirectory(dirname(operation.path));
      writeState(dir, state);
      // From this point the broker may stop this writer at any instant. Never
      // append to the session, even when the response is lost.
      let reply: BrokerRestartReply;
      try { reply = await brokerRequest(broker, { op: "restart", record: operation.path }); }
      catch (error) {
        ctx.ui.notify(`Teleport outcome is unknown; inspect ${operation.path} before continuing: ${String(error)}`, "error");
        await new Promise<void>(() => {});
        return;
      }
      if (reply.accepted !== true) {
        removeSessionCopy(destination);
        state = readState(dir); state.transition = previousTransition; writeState(dir, state);
        throw new Error(reply.error || "The broker rejected Teleport.");
      }
      await new Promise<void>(() => {}); // The broker stops this Pi; no further writes.
      return;
    }
    state.transition = { id: transitionId, phase: "prepared", from: sourceCwd, to: target, sourceSession: source, destinationSession: destination, startedAt: Date.now() };
    writeState(dir, state);

    let started = false;
    const originalProcessCwd = process.cwd();
    process.chdir(target);
    process.env.PI_TELEPORT_LOCAL_MODEL = JSON.stringify({ sessionFile: destination, expectedModel, stateDir: dir });
    let result: { cancelled: boolean };
    try { result = await ctx.switchSession(destination, { withSession: async (next) => {
      started = true;
      delete process.env.PI_TELEPORT_LOCAL_MODEL;
      let auth: Awaited<ReturnType<typeof next.modelRegistry.getApiKeyAndHeaders>> | undefined;
      try {
        if (next.model && next.model.provider === expectedModel.provider && next.model.id === expectedModel.id && next.thinkingLevel === expectedModel.thinkingLevel) auth = await next.modelRegistry.getApiKeyAndHeaders(next.model);
      } catch { /* Treat an authentication lookup failure as a failed handoff. */ }
      if (!auth?.ok) {
        const message = `Teleport could not restore ${expectedModel.provider}/${expectedModel.id} with thinking level ${expectedModel.thinkingLevel}. Source session: ${source}`;
        process.chdir(originalProcessCwd);
        process.env.PI_TELEPORT_LOCAL_MODEL = JSON.stringify({ sessionFile: source, expectedModel });
        try {
          const rollback = await next.switchSession(source, { withSession: async (restored) => {
            delete process.env.PI_TELEPORT_LOCAL_MODEL;
            const current = readState(dir);
            current.active = { cwd: sourceCwd, sessionFile: source };
            delete current.transition;
            writeState(dir, current);
            restored.ui.notify(message, "error");
            await restored.sendMessage({ customType: "pi-agent-teleport-failure", content: message, display: false, details: { outcome: { ...execution, status: "failed", text: message } satisfies TeleportOutcome } }, { triggerTurn: true, deliverAs: "followUp" });
          }});
          if (rollback.cancelled) next.ui.notify(message, "error");
        } catch (error) { console.error(`${message}\nRollback failed: ${String(error)}`); }
        finally { delete process.env.PI_TELEPORT_LOCAL_MODEL; }
        return;
      }
      const current = readState(dir);
      current.active = { cwd: target, sessionFile: destination };
      current.history.push({ from: qualifyLocation(sourceCwd, current.machine), to: qualifyLocation(target, current.machine), at: Date.now(), status: "completed" });
      delete current.transition;
      writeState(dir, current);
      try { removeMovedSession(source, destination); }
      catch (error) { next.ui.notify(`Teleport source cleanup requires inspection: ${String(error)}`, "error"); }
      next.ui.notify(`✦ Agent teleported: ${sourceCwd} → ${target}`, "info");
      await next.sendMessage({
        customType: "pi-agent-teleport-continuation",
        content: `Agent teleported: ${sourceCwd} → ${target}. Continue the original task from the destination. Do not repeat the teleport request.`,
        display: false,
        details: { outcome: { ...execution, status: "completed", text: `Agent teleported: ${sourceCwd} → ${target}` } satisfies TeleportOutcome },
      }, { triggerTurn: true, deliverAs: "followUp" });
    }}); } finally {
      delete process.env.PI_TELEPORT_LOCAL_MODEL;
      if (!started) process.chdir(originalProcessCwd);
    }
    if (result.cancelled || !started) { removeSessionCopy(destination); state = readState(dir); delete state.transition; writeState(dir, state); throw new Error("Teleport was cancelled."); }
  }

  type PendingOperation = { action: "jump" | "back"; target?: string; execution: TeleportExecution };
  const pending = new Map<string, PendingOperation>();
  let queuedToken: string | undefined;
  let stoppingForMove = false;

  // Pi only honors terminate when every sibling tool agrees. Wait for the full
  // batch to finish, then abort the source response loop before the handoff.
  pi.on("turn_end", (event, ctx) => {
    // Preserve Pi's queue delivery policy. Its public preview only exposes the
    // next queued message, and TUI abort would clear the entire queue.
    const needsStop = event.toolResults.length > 1 || event.toolResults.some((result) => result.toolName !== "teleport");
    if (queuedToken && needsStop && !ctx.hasPendingMessages() && event.context.pendingMessages.length === 0) {
      stoppingForMove = true;
      ctx.abort();
    }
  });
  // Pi may synthesize an empty error response when its next-turn preparation
  // observes our abort. This is an intentional handoff stop, not a model failure.
  pi.on("message_end", (event, ctx) => {
    const message = event.message;
    if (stoppingForMove && ctx.signal?.aborted && message.role === "assistant" &&
        message.content.length === 0 && ["aborted", "error"].includes(message.stopReason)) {
      return { message: { ...message, stopReason: "stop", errorMessage: undefined } };
    }
  });
  // Slash commands execute immediately in Pi, even with followUp delivery.
  // Wait until the tool turn has fully settled before replacing its session.
  pi.on("agent_settled", (_event, ctx) => {
    if (!queuedToken || !ctx.isIdle()) return;
    stoppingForMove = false;
    const token = queuedToken;
    queuedToken = undefined;
    pi.sendUserMessage(`/__teleport_internal ${token}`, { deliverAs: "followUp", expandPromptTemplates: true });
  });

  // Pi exposes session replacement only to command contexts. This command is an
  // internal one-shot transport for the agent tool and is not a public API.
  pi.registerCommand("__teleport_internal", {
    async handler(token, ctx) {
      const operation = pending.get(token);
      pending.delete(token);
      if (!operation || !ownsExecution(ctx, operation.execution)) return;
      try {
        if (operation.action === "jump") {
          if (!operation.target) throw new Error("A target directory is required.");
          await jump(ctx, operation.target, operation.execution);
        } else {
          const state = readState(dir);
          const previous = state.history.at(-1)?.from;
          if (!previous) throw new Error("Teleport history is empty.");
          if (state.returnRoute?.previous === previous) await returnRemote(ctx, operation.execution);
          else await jump(ctx, previous, operation.execution);
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        notify(ctx, message, "error");
        if (error instanceof UnknownRemoteOutcome) {
          publishOutcome(ctx, { ...operation.execution, status: "uncertain", text: `Teleport outcome unconfirmed: ${message}` });
          return;
        }
        pi.sendMessage({
          customType: "pi-agent-teleport-failure",
          content: `Teleport failed: ${message} Continue the original task from the current location.`,
          display: false,
          details: { outcome: { ...operation.execution, status: "failed", text: `Teleport failed: ${message}` } satisfies TeleportOutcome },
        }, { triggerTurn: true, deliverAs: "followUp" });
      }
    },
  });

  pi.registerTool({
    name: "teleport",
    label: "Teleport",
    description: [
      "Use teleport to move this persisted Pi session between local directories, Git worktrees, and remote machines.",
      "For remote moves, use jump with an ssh://MACHINE/absolute/directory target, then back to return through the recorded SSH channel. Remote moves require Herdr on both machines and the current Teleport installation on the destination. Do not change Pi versions to make a move.",
      "Use create when a feature or fix should be isolated in its own worktree. Create uses the repository of the current folder.",
      "Use back to return, then remove to safely clean up a Teleport-owned worktree. Remove requires resourceId from create or history.",
      "Local worktree operations use Git and leave Herdr panels unchanged. Local moves in Herdr-managed RPC sessions require a supported Teleport broker; otherwise use absolute paths and cwd.",
    ].join(" "),
    parameters: Type.Object({
      action: StringEnum(["jump", "back", "history", "create", "remove"] as const),
      target: Type.Optional(Type.String({ description: "For jump: a local directory or ssh://MACHINE/absolute/directory. MACHINE is the SSH target of a saved Herdr machine; in Herdr App, its name from `hc machine ls` also works." })),
      branch: Type.Optional(Type.String({ description: "For create: required name of the new branch; there is no default." })),
      base: Type.Optional(Type.String({ description: "For create: Git ref to start the new branch from. Defaults to HEAD in the current folder's repository." })),
      path: Type.Optional(Type.String({ description: "For create: destination of the new worktree, not the source repository. Relative paths resolve from the current folder. Defaults to a sibling named <current-folder>-<branch>, with characters outside letters, digits, '.', '_' and '-' in the branch replaced by '-'." })),
      resourceId: Type.Optional(Type.String()),
    }, { additionalProperties: false }),
    async execute(id, params, _signal, _onUpdate, ctx) {
      if (params.action === "history") {
        const state = readState(dir);
        const history = state.history;
        const resources = Object.values(state.resources);
        const routes = history.length ? history.map((entry) => `${entry.from} → ${entry.to}`).join("\n") : "Teleport history is empty.";
        const managed = resources.length ? resources.map((resource) => `${qualifyLocation(resource.path, resource.machine)} (${resource.branch}) — resourceId: ${resource.id}${resource.herdr ? ` — Herdr workspace: ${resource.herdr.workspaceId}` : ""}`).join("\n") : "none";
        return { content: [{ type: "text" as const, text: `${routes}\nManaged worktrees:\n${managed}` }], details: { history, resources } };
      }
      const handoff = readState(dir).pendingRemote;
      if (handoff) throw new Error(`A remote Teleport outcome needs inspection at ${handoff.receipt}. Keep the source idle; do not mutate its locations.`);
      if (params.action === "create") {
        if (!params.branch) throw new Error("A branch is required.");
        const resource = createManagedWorktree({ repo: ctx.cwd, branch: params.branch, base: params.base, path: params.path, stateDir: dir });
        return { content: [{ type: "text" as const, text: `Created worktree ${qualifyLocation(resource.path, resource.machine)}\nBranch: ${resource.branch}${resource.herdr ? `\nHerdr workspace: ${resource.herdr.workspaceId}` : ""}\nUse resourceId: ${resource.id} to remove this worktree` }], details: { resource } };
      }
      if (params.action === "remove") {
        if (!params.resourceId) throw new Error("A resourceId is required.");
        const resource = removeManagedWorktree({ repo: ctx.cwd, id: params.resourceId, stateDir: dir });
        return { content: [{ type: "text" as const, text: formatRemovedWorktree(resource) }], details: { resource } };
      }
      if (params.action === "jump" && !params.target) throw new Error("A target directory is required.");
      if (params.action === "jump") {
        const state = readState(dir);
        const target = parseTarget(params.target!, ctx.cwd, state.machine);
        if (target.host) assertRemoteAvailable();
        if (!target.host && !existsSync(target.path)) {
          throw new Error(`Directory does not exist: ${target.path}. Find the correct directory and retry teleport.`);
        }
        if (target.host && !getHerdrContext()) throw new Error("Remote Teleport requires Herdr on both machines. Local moves still work without Herdr.");
      }
      const state = readState(dir);
      const previous = params.action === "back" ? state.history.at(-1)?.from : undefined;
      if (previous && (state.returnRoute?.previous === previous || parseTarget(previous, ctx.cwd, state.machine).host)) {
        assertRemoteAvailable();
      }
      const localDestination = params.action === "jump" ? params.target : previous && state.returnRoute?.previous !== previous ? previous : undefined;
      if (ctx.mode === "rpc" && process.env.PI_HERDR_RPC_OWNER === String(process.ppid) && localDestination) {
        const target = parseTarget(localDestination, ctx.cwd, state.machine);
        if (!target.host && !brokerContext()) throw new Error(`Local Teleport is unavailable in this Herdr-managed session; no move occurred. Work in ${target.path} by absolute paths and cwd.`);
      }
      const current = qualifyLocation(ctx.cwd, state.machine);
      const destination = params.target ? parseTarget(params.target, ctx.cwd, state.machine) : undefined;
      const target = destination ? qualifyLocation(destination.path, destination.host ?? state.machine) : "previous location";
      if (pending.size) throw new Error("A Teleport move is already queued. Wait for it to finish.");
      const token = randomUUID();
      const execution = executions.get(id);
      if (!execution || !ownsExecution(ctx, execution)) throw new Error("Teleport requires its originating execution on the active session branch.");
      pending.set(token, { action: params.action, target: params.target, execution });
      queuedToken = token;
      return {
        content: [{ type: "text" as const, text: `✦ Agent teleport queued: ${current} → ${target}` }],
        details: { action: params.action, target: params.target, execution },
        terminate: true,
      };
    },
    renderCall(args, theme, context) {
      const component = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
      const title = theme.fg("toolTitle", theme.bold("✦ Agent teleport"));
      if (args.action === "jump" && args.target) {
        const localModel = process.env.PI_TELEPORT_LOCAL_MODEL;
        const renderDir = localModel ? (JSON.parse(localModel) as { stateDir?: string }).stateDir ?? dir : dir;
        const state = readState(renderDir);
        const previous = renderedMoves.get(component);
        const transition = state.transition;
        let transitionCwd: string | undefined;
        if (transition && context.cwd === transition.to) {
          try {
            const parsed = parseTarget(args.target, transition.from, state.machine);
            if (!parsed.host && parsed.path === transition.to) transitionCwd = transition.from;
          } catch { /* Invalid input is reported by execute. */ }
        }
        const cwd = previous?.cwd ?? transitionCwd ?? context.cwd;
        let target = args.target;
        try {
          const parsed = parseTarget(args.target, cwd, state.machine);
          target = qualifyLocation(parsed.path, parsed.host ?? state.machine);
        } catch { /* Invalid input is reported by execute, not by the renderer. */ }
        const completed = state.history.findLast((entry) => entry.to === target);
        const current = qualifyLocation(cwd, state.machine);
        const source = previous?.source ?? (current === target && completed ? completed.from : current);
        renderedMoves.set(component, { cwd, source });
        component.setText(`${title}\n  ${theme.fg("accent", source)}\n  ${theme.fg("muted", "└─→")} ${theme.fg("warning", target)}`);
      } else if (args.action === "back") {
        component.setText(`${title} ${theme.fg("accent", "←")} ${theme.fg("muted", "previous location")}`);
      } else if (args.action === "create") {
        component.setText(`${title} ${theme.fg("accent", "+ worktree")} ${theme.fg("muted", args.branch ?? "branch required")}`);
      } else if (args.action === "remove") {
        const resource = args.resourceId ? readState(dir).resources[args.resourceId] : undefined;
        if (resource) {
          component.setText(`${title} ${theme.fg("warning", "− worktree")}\n  ${theme.fg("accent", qualifyLocation(resource.path, resource.machine))}\n  ${theme.fg("muted", "branch:")} ${theme.fg("warning", resource.branch)}`);
        } else if (!context.lastComponent) {
          component.setText(`${title} ${theme.fg("warning", "− worktree")}${args.resourceId ? "" : ` ${theme.fg("muted", "resource required")}`}`);
        }
      } else {
        component.setText(`${title} ${theme.fg("muted", "history")}`);
      }
      return component;
    },
    renderResult(result, options, theme, context) {
      if (options.isPartial) return new Text(theme.fg("warning", "  ◌ preparing destination…"), 0, 0);
      const text = result.content?.find((item) => item.type === "text")?.text ?? "";
      if (!text) return new Text("", 0, 0);
      if (context.isError) return new Text(`  ${theme.fg("error", "✗")} ${theme.fg("error", text)}`, 0, 0);
      const details = result.details as { action?: string; history?: Array<{ from: string; to: string }>; resources?: Resource[] } | undefined;
      if (details?.history) {
        const routes = details.history.map((entry) =>
          `  ${theme.fg("accent", entry.from)} ${theme.fg("muted", "→")} ${theme.fg("warning", entry.to)}`
        );
        const worktrees = details.resources?.length
          ? details.resources.map((resource) => `  ${theme.fg("accent", qualifyLocation(resource.path, resource.machine))} ${theme.fg("muted", `(${resource.branch}) resourceId: ${resource.id}`)}`).join("\n")
          : theme.fg("muted", "  None");
        return new Text(`${routes.length ? routes.join("\n") : theme.fg("muted", "  No teleport history.")}\n  ${theme.fg("muted", "Managed worktrees:")}\n${worktrees}`, 0, 0);
      }
      const prefix = details?.action === "jump" || details?.action === "back"
        ? theme.fg("warning", "  ◌ queued")
        : theme.fg("success", "  ✓");
      return new Text(`${prefix} ${theme.fg("toolOutput", text)}`, 0, 0);
    },
  });
  function requireMatchingRecord(record: BrokerRecord, t: import("./core.ts").Transition): void {
    if (record.id !== t.id || record.source.cwd !== t.from || record.source.session !== t.sourceSession || record.target.cwd !== t.to || record.target.session !== t.destinationSession) throw new Error("Broker record does not match the Teleport transition; inspection required.");
  }
  function finishBrokerDelivery(ctx: ExtensionContext, id: string) {
    const state = readState(dir);
    const t = state.transition;
    if (!t?.broker || t.id !== id) return;
    const delivered = ctx.sessionManager.getBranch().some((entry) => entry.type === "custom_message" && ["pi-agent-teleport-continuation", "pi-agent-teleport-failure"].includes(entry.customType) && (entry.details as { brokerOperationId?: string } | undefined)?.brokerOperationId === id);
    if (!delivered) return;
    const record = readBrokerRecord(t.broker.record);
    requireMatchingRecord(record, t);
    if (record.state === "committed" && ctx.sessionManager.getSessionFile() === t.destinationSession) {
      const session = openSync(t.destinationSession, "r");
      try { fsyncSync(session); } finally { closeSync(session); }
      removeMovedSession(t.sourceSession, t.destinationSession);
    }
    else if (record.state !== "failed" || ctx.sessionManager.getSessionFile() !== t.sourceSession) return;
    // Retain the transition: broker recovery replays the same operation record.
    // The branch entry remains the only continuation idempotency marker.
  }
  pi.on("message_end", (event, ctx) => {
    if (event.message.role !== "custom") return;
    const id = (event.message.details as { brokerOperationId?: string } | undefined)?.brokerOperationId;
    if (id) setImmediate(() => {
      try { finishBrokerDelivery(ctx, id); }
      catch (error) { ctx.ui.notify(`Teleport source cleanup requires inspection: ${String(error)}`, "error"); }
    });
  });

  async function beginBrokerArrival(ctx: ExtensionContext, recordPath: string) {
    const broker = brokerContext();
    const state = readState(dir);
    const record = readBrokerRecord(recordPath);
    const t = state.transition?.broker?.record === recordPath ? state.transition : JSON.parse(readFileSync(`${recordPath}.teleport.json`, "utf8")) as NonNullable<typeof state.transition>;
    if (!broker || !t?.broker || t.broker.record !== recordPath) throw new Error("Missing broker or matching Teleport transition; inspection required.");
    requireMatchingRecord(record, t);
    const file = ctx.sessionManager.getSessionFile();
    const target = file === t.destinationSession && realpathSync(ctx.cwd) === realpathSync(t.to);
    const source = file === t.sourceSession && realpathSync(ctx.cwd) === realpathSync(t.from);
    if (!target && !source) throw new Error("Broker arrival has an unexpected session or directory; inspection required.");
    const problem = target ? await destinationProblem(ctx, t.broker.expectedModel) : undefined;
    const request = problem ? { op: "abort" as const, record: recordPath, id: t.id, error: problem } : { op: "arrived" as const, record: recordPath, id: t.id };
    // Flush the request before returning, but never await its reply here: the
    // broker needs RPC readiness, which itself depends on session_start returning.
    let sent!: () => void;
    const requestSent = new Promise<void>((resolve) => { sent = resolve; });
    const response = brokerRequest(broker, request, undefined, sent);
    void response.then((reply) => {
      if (problem) return;
      const current = readBrokerRecord(recordPath);
      requireMatchingRecord(current, t);
      if ((target && (reply.committed !== true || current.state !== "committed")) || (source && (reply.committed !== false || current.state !== "failed"))) throw new Error("Broker response and durable outcome disagree; inspection required.");
      const latest = readState(dir);
      latest.transition = t;
      latest.active = { cwd: ctx.cwd, sessionFile: file! };
      if (target && !t.broker!.restart && !latest.history.some((entry) => entry.at === t.startedAt && entry.from === qualifyLocation(t.from, latest.machine) && entry.to === qualifyLocation(t.to, latest.machine))) latest.history.push({ from: qualifyLocation(t.from, latest.machine), to: qualifyLocation(t.to, latest.machine), at: t.startedAt, status: "completed" });
      writeState(dir, latest);
      const failureReason = current.state === "failed" ? current.error : "The broker restored the source.";
      const restart = t.broker!.restart;
      if (restart?.discardResult) rmSync(restart.resultFile, { force: true });
      else if (restart && existsSync(restart.resultFile)) writeRestartResult(restart, target ? { ok: true, afterVersion: VERSION } : { ok: false, error: failureReason });
      const alreadyDelivered = ctx.sessionManager.getBranch().some((entry) => entry.type === "custom_message" && entry.customType === (target ? "pi-agent-teleport-continuation" : "pi-agent-teleport-failure") && (entry.details as { brokerOperationId?: string } | undefined)?.brokerOperationId === t.id);
      if (alreadyDelivered) { finishBrokerDelivery(ctx, t.id); return; }
      const message = restart
        ? target ? `Pi restarted (${restart.beforeVersion} → ${VERSION}). Continue the original task.` : `Pi restart failed: ${failureReason} Continue the original task.`
        : target ? `Agent teleported: ${t.from} → ${t.to}. Continue the original task from the destination. Do not repeat the teleport request.` : `Teleport failed: ${failureReason} Continue the original task from the source.`;
      const execution = t.broker!.execution;
      const outcome = execution ? { ...execution, status: target ? "completed" as const : "failed" as const, text: message } satisfies TeleportOutcome : undefined;
      pi.sendMessage({ customType: target ? "pi-agent-teleport-continuation" : "pi-agent-teleport-failure", content: message, display: false, details: { brokerOperationId: t.id, outcome } }, { triggerTurn: true, deliverAs: "followUp" });
    }).catch((error) => { ctx.ui.notify(`Teleport outcome requires inspection: ${String(error)}`, "error"); ctx.shutdown(); });
    await Promise.race([requestSent, response.then(() => undefined)]);
  }

  pi.on("session_start", async (_event, ctx) => {
    if (process.env.PI_TELEPORT_PREFLIGHT) return;
    restartContext = ctx;
    const generation = ++reportGeneration;
    clearTimeout(reportRetry);
    executions.clear();
    sessionId = ctx.sessionManager.getSessionId();
    dir = dataDir(sessionId);
    const brokerRecord = process.env.PI_HERDR_RPC_OWNER === String(process.ppid) ? process.env.PI_HERDR_TELEPORT_RECORD : undefined;
    if (brokerRecord) {
      delete process.env.PI_HERDR_TELEPORT_RECORD;
      try { await beginBrokerArrival(ctx, brokerRecord); }
      catch (error) { ctx.ui.notify(`Teleport arrival requires inspection: ${String(error)}`, "error"); ctx.shutdown(); }
      return;
    }
    if (ctx.mode !== "tui" || !process.stdout.isTTY) return;
    const env = { ...process.env };
    const token = await processToken(env);
    if (generation !== reportGeneration) return;
    reportToken = token;
    writeFolderReport(ctx.mode, folderReport(ctx.cwd, { token }));
    if (!token && env.HC_TERMINAL_ID && env.HC_TERMINAL_SOCKET && (!env.HC_SOCKET || env.HC_SOCKET === env.HC_TERMINAL_SOCKET)) {
      const retry = (delay: number) => {
        reportRetry = setTimeout(async () => {
          const token = await processToken(env);
          if (generation !== reportGeneration) return;
          if (token) {
            reportToken = token;
            writeFolderReport(ctx.mode, folderReport(ctx.cwd, { token }));
          } else retry(Math.min(delay * 2, 30_000));
        }, delay);
        reportRetry.unref();
      };
      retry(1000);
    }
  });
  // A replaced session's successor reports its own folder. Only an exit ends it:
  // after a move, with a handoff that asks Herdr to move the shell Pi returns
  // to; otherwise by clearing it, so that shell is shown in its own folder.
  pi.on("session_shutdown", (event, ctx) => {
    reportGeneration++;
    clearTimeout(reportRetry);
    if (event.reason === "quit" && !process.env.PI_TELEPORT_PREFLIGHT) writeFolderReport(ctx.mode, quitReport(ctx.cwd, reportToken));
  });
  // The initial arrival command runs only after Pi has finished every startup hook.
  pi.registerCommand("__teleport_arrival", {
    description: "Complete a pending Teleport arrival",
    handler: async (_args, ctx) => {
      if (process.env.PI_TELEPORT_PREFLIGHT || process.env.PI_TELEPORT_HANDOFF || process.env.PI_TELEPORT_CONTINUATION) await completeStartup(ctx);
    },
  });
  pi.on("resources_discover", async (_event, ctx) => {
    if (process.env.PI_TELEPORT_PREFLIGHT || process.env.PI_TELEPORT_HANDOFF || process.env.PI_TELEPORT_CONTINUATION || (process.env.PI_HERDR_TELEPORT_RECORD && process.env.PI_HERDR_RPC_OWNER === String(process.ppid))) return;
    const localModel = process.env.PI_TELEPORT_LOCAL_MODEL;
    if (localModel) {
      const { sessionFile, expectedModel } = JSON.parse(localModel) as { sessionFile: string; expectedModel: ModelIdentity };
      if (ctx.sessionManager.getSessionFile() === sessionFile) {
        const model = ctx.modelRegistry.find(expectedModel.provider, expectedModel.id);
        if (model && await pi.setModel(model)) pi.setThinkingLevel(expectedModel.thinkingLevel);
        return;
      }
    }
    await completeStartup(ctx);
  });
  async function completeStartup(ctx: ExtensionContext) {
    const preflight = process.env.PI_TELEPORT_PREFLIGHT;
    if (preflight) {
      // A disposable check process: report the verdict and touch no Teleport state.
      delete process.env.PI_TELEPORT_PREFLIGHT;
      const expected = process.env.PI_TELEPORT_EXPECTED_MODEL ? JSON.parse(process.env.PI_TELEPORT_EXPECTED_MODEL) : undefined;
      delete process.env.PI_TELEPORT_EXPECTED_MODEL;
      const problem = await destinationProblem(ctx, expected);
      writeReadiness(preflight, problem ? { ok: false, error: problem } : { ok: true, pid: process.pid, cwd: realpathSync(process.cwd()), sessionFile: ctx.sessionManager.getSessionFile() ?? "" });
      return;
    }
    const handoffFile = process.env.PI_TELEPORT_HANDOFF;
    let arrivalExecution: TeleportExecution | undefined;
    let sourcePlatform: string | undefined;
    let sourceBashHidden = false;
    if (handoffFile) {
      delete process.env.PI_TELEPORT_HANDOFF;
      let handoff: any;
      let herdr: HerdrContext | undefined;
      try {
        handoff = JSON.parse(readFileSync(handoffFile, "utf8"));
        arrivalExecution = handoff.execution;
        sourcePlatform = handoff.sourcePlatform;
        sourceBashHidden = handoff.sourceBashHidden === true;
        if (!arrivalExecution || !ownsExecution(ctx, arrivalExecution)) throw new Error("Teleport arrival does not own an execution on this session branch.");
        herdr = getHerdrContext();
        if (!herdr) throw new Error("Destination Pi is not running in its own native Herdr pane.");
        if (handoff.helperBinding) {
          const binding = handoff.helperBinding;
          if (typeof binding.root !== "string" || !binding.root || binding.session !== sessionId || typeof binding.operationId !== "string" || !binding.operationId || typeof binding.token !== "string" || !binding.token) throw new Error("Invalid helper ownership binding.");
          const terminal = runCore(herdr, ["get", herdr.paneId, "--json"]);
          const label = JSON.parse(terminal.labels?.["herdr.helper-root"] ?? "null");
          if (label?.root !== binding.root || label?.session !== binding.session || label?.operationId !== binding.operationId) throw new Error("Helper ownership label does not match the arrival.");
        }
        const problem = await destinationProblem(ctx, handoff.expectedModel);
        if (problem) throw new Error(problem);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // Give the waiting source the exact reason instead of letting it time out.
        if (handoff?.socket && handoff?.token) {
          try { await requestController(handoff, { action: "failed", operationId: handoff.operationId, error: message }); } catch { /* Process observation or the launch-exit receipt still reports failure. */ }
        }
        ctx.ui.notify(`Teleport arrival not committed: ${message}`, "error");
        ctx.shutdown();
        return;
      }
      const ready = {
        operationId: handoff.operationId, fingerprint: implementation,
        sessionId, cwd: realpathSync(ctx.cwd), sessionFile: ctx.sessionManager.getSessionFile(), paneId: herdr.paneId, pid: process.pid, agentDir: agentDirectory(),
      };
      try {
        await confirmArrival(handoff, ready);
      } catch (error) {
        ctx.ui.notify(`Teleport arrival not committed: ${error instanceof Error ? error.message : String(error)}`, "error");
        ctx.shutdown();
        return;
      }
      if (handoff.helperBinding) {
        // Only a committed arrival with authoritative ownership can continue.
        // Publish that proof without requiring a second callback from the controller.
        for (;;) {
          try {
            const api = ownershipAPI();
            if (!api) throw new Error("Helper ownership provider is unavailable.");
            const arrived = await api.command("arrive", { operationId: handoff.helperBinding.operationId, token: handoff.helperBinding.token });
            if (!arrived || arrived.root !== handoff.helperBinding.root) throw new Error("Helper ownership arrived at a different root.");
            const sessionFile = ready.sessionFile;
            if (!sessionFile) throw new Error("The arriving helper no longer has a saved session.");
            const receipt: OwnershipReceipt & { ok: true } = { ...ready, sessionFile, bindingOperationId: handoff.helperBinding.operationId, ok: true };
            writeReadiness(join(dirname(handoff.commitFile), ownershipReceiptName), receipt);
            break;
          } catch {
            await new Promise((resolve) => setTimeout(resolve, 500));
          }
        }
      }
    }
    const encodedContinuation = process.env.PI_TELEPORT_CONTINUATION;
    // The source process owns the pending handoff. Report readiness, then do not
    // reconcile or start another turn until the source commits this destination.
    if (encodedContinuation) {
      const { receipt, expectedModel } = JSON.parse(Buffer.from(encodedContinuation, "base64url").toString("utf8")) as { receipt?: string; expectedModel?: ModelIdentity };
      const closeArrival = (message: string) => {
        delete process.env.PI_TELEPORT_CONTINUATION;
        ctx.ui.notify(`Teleport arrival not committed: ${message}`, "error");
        ctx.shutdown();
      };
      const problem = await destinationProblem(ctx, expectedModel);
      try {
        if (receipt) writeReadiness(receipt, problem ? { ok: false, error: problem } : { ok: true, pid: process.pid, cwd: realpathSync(process.cwd()), sessionFile: ctx.sessionManager.getSessionFile() ?? "" });
      } catch (error) { closeArrival(`Could not report readiness: ${String(error)}`); return; }
      if (problem) { closeArrival(problem); return; }
      // Only a committed or rolled-back state releases this gate. A slow source
      // or delayed startup hook must not shut down a live destination.
      while (readState(dir).transition) await new Promise((r) => setTimeout(r, 50));
      // A rolled-back handoff restores the source as active; this copy must not continue.
      if (readState(dir).active?.sessionFile !== ctx.sessionManager.getSessionFile()) { closeArrival("The source rolled the handoff back."); return; }
    }
    const state = reconcileState(dir);
    const file = ctx.sessionManager.getSessionFile();
    if (file) {
      state.active = { cwd: ctx.cwd, sessionFile: file, ...(getHerdrContext() ? { herdr: getHerdrContext() } : {}) };
      writeState(dir, state);
    }
    if (handoffFile) {
      const active = pi.getActiveTools();
      const next = arrivalTools(sourcePlatform ?? "", process.platform, active, pi.getAllTools(), pi.getSettings(), sourceBashHidden);
      if (next !== active) pi.setActiveTools(next);
      const route = state.history.at(-1);
      ctx.ui.setStatus("teleport-location", `Teleport · ${state.machine ?? "local"}`);
      ctx.ui.notify(`✦ Agent teleported: ${route?.from} → ${route?.to}`, "info");
      pi.sendMessage({
        customType: "pi-agent-teleport-continuation",
        content: `Agent teleported: ${route?.from} → ${route?.to}. This Pi process is now running at ${qualifyLocation(ctx.cwd, state.machine)}. Continue the original task from here. Do not repeat the teleport request. Use teleport back for the recorded return journey.`,
        display: false,
        details: { outcome: arrivalExecution ? { ...arrivalExecution, status: "completed", text: `Agent teleported: ${route?.from} → ${route?.to}` } satisfies TeleportOutcome : undefined },
      }, { triggerTurn: true, deliverAs: "followUp" });
    }
    if (encodedContinuation) {
      delete process.env.PI_TELEPORT_CONTINUATION;
      const continuation = JSON.parse(Buffer.from(encodedContinuation, "base64url").toString("utf8")) as { execution: TeleportExecution; from: string; to: string };
      if (!ownsExecution(ctx, continuation.execution)) return;
      pi.sendMessage({
        customType: "pi-agent-teleport-continuation",
        content: `Agent teleported: ${continuation.from} → ${continuation.to}. Continue the original task from the destination. Do not repeat the teleport request.`,
        display: false,
        details: { outcome: { ...continuation.execution, status: "completed", text: `Agent teleported: ${continuation.from} → ${continuation.to}` } satisfies TeleportOutcome },
      }, { triggerTurn: true, deliverAs: "followUp" });
    }
  }
}
