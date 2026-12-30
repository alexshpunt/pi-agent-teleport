import { randomUUID } from "node:crypto";
import { placeArchive, removeMovedSession, removeSessionCopy } from "./archive.ts";
import { existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { SessionManager, type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Text } from "@earendil-works/pi-tui";
import { ownsExecution, registerTeleportOutput, type TeleportExecution, type TeleportOutcome } from "./output.ts";
import { createManagedWorktree, readState, reconcileState, removeManagedWorktree, writeState, type Resource } from "./core.ts";
import { preflightSession, writeReadiness, type ModelIdentity } from "./readiness.ts";
import { clearedFolderReport, folderReport, writeFolderReport } from "./folder-report.ts";
import { StringEnum } from "./string-enum.ts";
import { agentDirectory, localTarget, qualifyLocation } from "./location.ts";

const extensionFile = fileURLToPath(import.meta.url);

function dataDir(sessionId: string): string { return join(agentDirectory(), "teleport", sessionId); }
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
/** Describe a removed worktree using human-facing identifiers. */
export function formatRemovedWorktree(resource: Resource): string {
  return `Removed worktree ${qualifyLocation(resource.path, resource.machine)}\nBranch: ${resource.branch}`;
}

export default function teleport(pi: ExtensionAPI) {
  registerTeleportOutput(pi);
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
  let dir = dataDir("unknown");
  const notify = (ctx: ExtensionCommandContext, text: string, level: "info" | "error" = "info") => ctx.ui.notify(text, level);

  function sessionText(ctx: ExtensionCommandContext): string {
    const header = ctx.sessionManager.getHeader();
    if (!header) throw new Error("Teleport requires a persisted Pi session.");
    return `${[header, ...ctx.sessionManager.getEntries()].map((entry) => JSON.stringify(entry)).join("\n")}\n`;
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
    try { await preflightSession({ target, sessionText: sessionText(ctx), expectedModel: selectedModel(ctx) }); }
    finally { ctx.ui.setStatus("teleport-check", undefined); }
  }

  async function jump(ctx: ExtensionCommandContext, rawTarget: string, execution: TeleportExecution) {
    const sourceCwd = ctx.cwd;
    const target = realpathSync(localTarget(rawTarget, ctx.cwd, readState(dir).machine));
    const expectedModel = selectedModel(ctx);
    // In-process replacement disposes this session before the destination starts. Prove the destination starts first.
    await checkDestination(ctx, target);
    const { source, destination } = serialize(ctx, target);
    let state = readState(dir);
    const transitionId = randomUUID();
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
          await jump(ctx, previous, operation.execution);
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        notify(ctx, message, "error");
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
      "Use teleport to move this persisted Pi session between local directories and Git worktrees.",
      "Use jump with a directory to move, and back to return to the previous one.",
      "Use create when a feature or fix should be isolated in its own worktree. Create uses the repository of the current folder.",
      "Use remove from outside a Teleport-owned worktree to safely clean it up. Remove requires resourceId from create or history.",
    ].join(" "),
    parameters: Type.Object({
      action: StringEnum(["jump", "back", "history", "create", "remove"] as const),
      target: Type.Optional(Type.String({ description: "For jump: a local directory." })),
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
        const managed = resources.length ? resources.map((resource) => `${qualifyLocation(resource.path, resource.machine)} (${resource.branch}) — resourceId: ${resource.id}`).join("\n") : "none";
        return { content: [{ type: "text" as const, text: `${routes}\nManaged worktrees:\n${managed}` }], details: { history, resources } };
      }
      if (params.action === "create") {
        if (!params.branch) throw new Error("A branch is required.");
        const resource = createManagedWorktree({ repo: ctx.cwd, branch: params.branch, base: params.base, path: params.path, stateDir: dir });
        return { content: [{ type: "text" as const, text: `Created worktree ${qualifyLocation(resource.path, resource.machine)}\nBranch: ${resource.branch}\nUse resourceId: ${resource.id} to remove this worktree` }], details: { resource } };
      }
      if (params.action === "remove") {
        if (!params.resourceId) throw new Error("A resourceId is required.");
        const resource = removeManagedWorktree({ repo: ctx.cwd, id: params.resourceId, stateDir: dir });
        return { content: [{ type: "text" as const, text: formatRemovedWorktree(resource) }], details: { resource } };
      }
      const state = readState(dir);
      const destination = params.action === "jump" ? params.target : state.history.at(-1)?.from;
      if (!destination) throw new Error(params.action === "jump" ? "A target directory is required." : "Teleport history is empty.");
      const target = localTarget(destination, ctx.cwd, state.machine);
      if (!existsSync(target)) throw new Error(`Directory does not exist: ${target}. Find the correct directory and retry teleport.`);
      if (pending.size) throw new Error("A Teleport move is already queued. Wait for it to finish.");
      const token = randomUUID();
      const execution = executions.get(id);
      if (!execution || !ownsExecution(ctx, execution)) throw new Error("Teleport requires its originating execution on the active session branch.");
      pending.set(token, { action: params.action, target: params.target, execution });
      queuedToken = token;
      return {
        content: [{ type: "text" as const, text: `✦ Agent teleport queued: ${qualifyLocation(ctx.cwd, state.machine)} → ${qualifyLocation(target, state.machine)}` }],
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
            if (localTarget(args.target, transition.from, state.machine) === transition.to) transitionCwd = transition.from;
          } catch { /* Invalid input is reported by execute. */ }
        }
        const cwd = previous?.cwd ?? transitionCwd ?? context.cwd;
        let target = args.target;
        try {
          target = qualifyLocation(localTarget(args.target, cwd, state.machine), state.machine);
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
  pi.on("session_start", (_event, ctx) => {
    if (process.env.PI_TELEPORT_PREFLIGHT) return;
    executions.clear();
    dir = dataDir(ctx.sessionManager.getSessionId());
    writeFolderReport(ctx.mode, folderReport(ctx.cwd));
  });
  // A replaced session's successor reports its own folder. Only an exit clears it,
  // so the shell that Pi returns to is shown in its own folder.
  pi.on("session_shutdown", (event, ctx) => {
    if (event.reason === "quit" && !process.env.PI_TELEPORT_PREFLIGHT) writeFolderReport(ctx.mode, clearedFolderReport);
  });
  // The disposable check process gets this command after it has finished every startup hook.
  pi.registerCommand("__teleport_arrival", {
    description: "Report whether this Pi can continue a Teleport session",
    handler: async (_args, ctx) => {
      if (process.env.PI_TELEPORT_PREFLIGHT) await reportPreflight(ctx, process.env.PI_TELEPORT_PREFLIGHT);
    },
  });
  /** Report the verdict of a disposable check process and touch no Teleport state. */
  async function reportPreflight(ctx: ExtensionContext, receipt: string) {
    delete process.env.PI_TELEPORT_PREFLIGHT;
    const expected = process.env.PI_TELEPORT_EXPECTED_MODEL ? JSON.parse(process.env.PI_TELEPORT_EXPECTED_MODEL) : undefined;
    delete process.env.PI_TELEPORT_EXPECTED_MODEL;
    const problem = await destinationProblem(ctx, expected);
    writeReadiness(receipt, problem ? { ok: false, error: problem } : { ok: true });
  }
  pi.on("resources_discover", async (_event, ctx) => {
    if (process.env.PI_TELEPORT_PREFLIGHT) return;
    const localModel = process.env.PI_TELEPORT_LOCAL_MODEL;
    if (localModel) {
      const { sessionFile, expectedModel } = JSON.parse(localModel) as { sessionFile: string; expectedModel: ModelIdentity };
      if (ctx.sessionManager.getSessionFile() === sessionFile) {
        const model = ctx.modelRegistry.find(expectedModel.provider, expectedModel.id);
        if (model && await pi.setModel(model)) pi.setThinkingLevel(expectedModel.thinkingLevel);
        return;
      }
    }
    const state = reconcileState(dir);
    const file = ctx.sessionManager.getSessionFile();
    if (!file) return;
    state.active = { cwd: ctx.cwd, sessionFile: file };
    writeState(dir, state);
  });
}
