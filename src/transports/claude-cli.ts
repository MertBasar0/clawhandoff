import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import { join, parse, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isArtifactMode, MAX_ARTIFACT_REPLY_BYTES, type ArtifactMode } from "../artifact.js";
import {
  parseClaudeCliWorkerSpec,
  type ClaudeCliWorkerSpec,
} from "../claude-cli-worker.js";
import {
  BridgeError,
  type ClaudeCliObservedResult,
  type ClaudeCliPermissionMode,
  type ClaudeCliTargetConfig,
  type DeliveryDiagnosis,
  type HandoffMode,
  type HandoffResultEnvelopeV2,
  type PreflightResult,
  type SessionRecord,
  type TurnRecord,
} from "../types.js";
import { buildUncertainObserved, type TransportAdapter, type TransportHostContext } from "./types.js";

const DEFAULT_CLAUDE_CLI_TOOLS = ["Read", "Glob", "Grep", "Edit", "Write"];
const PRODUCER_TOOLS = new Set(["Read", "Glob", "Grep"]);
const DEFAULT_STALE_HEARTBEAT_MS = 60_000;
// A live worker writes a heartbeat every 250 ms.
const DEAD_WORKER_GRACE_MS = 2_000;
const WORKER_MODULE_PATH = fileURLToPath(new URL("../claude-cli-worker.js", import.meta.url));
const SESSION_KEY_RE = /^claude-cli:([^:]+):([a-f0-9]{16}):(bypassPermissions|acceptEdits)#(.+)$/;

export type ClaudeCliWorkerLauncher = (
  dbPath: string,
  handoffId: string,
  turnId: string,
) => Promise<void>;

function safeRealpathOrResolve(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function normalizeTools(tools?: readonly string[]): string[] {
  return [...(tools ?? DEFAULT_CLAUDE_CLI_TOOLS)];
}

/** The exact tools of an artifact mode. Refuses a target whose isolation flags are switched off. */
function artifactModeTools(target: ClaudeCliTargetConfig, mode: ArtifactMode): string[] {
  if (target.safeMode === false || target.strictMcpConfig === false || target.disableSlashCommands === false) {
    throw new BridgeError(
      "INVALID_CONTRACT_CONFLICT",
      `Mode "${mode}" requires safeMode, strictMcpConfig and disableSlashCommands on target "${target.targetId}".`,
    );
  }
  if (mode === "review_artifact") return [];
  const tools = [...new Set(normalizeTools(target.tools))].filter((tool) => PRODUCER_TOOLS.has(tool));
  if (tools.length === 0) {
    throw new BridgeError(
      "INVALID_CONTRACT_CONFLICT",
      `Mode "produce_artifact" needs at least one of Read, Glob or Grep in the tools of target "${target.targetId}".`,
    );
  }
  return tools;
}

function effectivePermissionMode(target: ClaudeCliTargetConfig): ClaudeCliPermissionMode {
  return target.permissionMode ?? "bypassPermissions";
}

function computeBaseProfileHash(target: ClaudeCliTargetConfig, mode?: HandoffMode): string {
  const payload = [
    safeRealpathOrResolve(target.executable),
    target.executableArgs ?? [],
    target.cwd ? safeRealpathOrResolve(target.cwd) : null,
    normalizeTools(target.tools),
    target.safeMode ?? true,
    target.strictMcpConfig ?? true,
    target.disableSlashCommands ?? true,
    // Other modes keep their original hash, so handoffs from earlier releases still match.
    ...(isArtifactMode(mode) ? [mode, artifactModeTools(target, mode)] : []),
  ];
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 16);
}

function parseSessionKey(
  remoteSessionKey?: string,
): { targetId: string; profileHash: string; pinnedMode: ClaudeCliPermissionMode; handoffId: string } | null {
  const match = SESSION_KEY_RE.exec(remoteSessionKey ?? "");
  if (!match) return null;
  return {
    targetId: match[1]!,
    profileHash: match[2]!,
    pinnedMode: match[3] as ClaudeCliPermissionMode,
    handoffId: match[4]!,
  };
}

function buildDesktopResumeCommand(cliSessionId: string): string {
  return `claude --desktop --resume ${cliSessionId}`;
}

function buildObservedMeta(
  cliSessionId: string,
  permissionMode: ClaudeCliPermissionMode,
  verifiedInit: boolean,
  permissionDenials?: string[],
  attestedTools?: string[],
): ClaudeCliObservedResult {
  return {
    cliSessionId,
    permissionMode,
    verifiedInit,
    desktopResumeCommand: buildDesktopResumeCommand(cliSessionId),
    ...(permissionDenials && permissionDenials.length > 0 ? { permissionDenials } : {}),
    ...(attestedTools ? { tools: attestedTools, toolsAttested: true } : {}),
  };
}

/** True only when the OS says the process does not exist. EPERM means it is alive. */
function isDead(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ESRCH";
  }
}

function classifyFailureDiagnosis(
  errorText: string,
  verifiedInit: boolean,
  permissionDenials?: string[],
): DeliveryDiagnosis {
  if (!verifiedInit && /session id|permission mode|tools attestation/i.test(errorText)) {
    return {
      phase: "in_flight",
      sent: "yes",
      category: "contract",
      retrySafe: false,
      summary: errorText,
      remediation: "Verify the configured Claude CLI version, permissionMode and tools before starting a new handoff.",
    };
  }
  if (permissionDenials && permissionDenials.length > 0) {
    return {
      phase: "post_send",
      sent: "yes",
      category: "permission",
      retrySafe: false,
      summary: errorText,
      remediation: `Tool(s) denied by Claude CLI policy (${permissionDenials.join(", ")}). Adjust target tools/permissionMode or revise the task.`,
    };
  }
  if (/auth|login|credential|unauthorized|token/i.test(errorText)) {
    return {
      phase: "post_send",
      sent: "yes",
      category: "auth",
      retrySafe: false,
      summary: errorText,
      remediation: "Verify local Claude Code CLI authentication (`claude auth status` / login) and retry.",
    };
  }
  if (/timed? ?out/i.test(errorText)) {
    return {
      phase: "in_flight",
      sent: "unknown",
      category: "timeout",
      retrySafe: false,
      summary: errorText,
    };
  }
  return {
    phase: "post_send",
    sent: "yes",
    category: "provider_error",
    retrySafe: false,
    summary: errorText,
  };
}

async function defaultLaunchWorker(dbPath: string, handoffId: string, turnId: string): Promise<void> {
  const child = spawn(process.execPath, [WORKER_MODULE_PATH, dbPath, handoffId, turnId], {
    windowsHide: true,
    detached: true,
    stdio: "ignore",
  });
  await new Promise<void>((resolveSpawn, rejectSpawn) => {
    child.once("error", rejectSpawn);
    child.once("spawn", resolveSpawn);
  });
  child.unref();
}

function killPidBestEffort(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return;
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    // Already exited or inaccessible.
  }
}

function validateExecutableAndCwd(target: ClaudeCliTargetConfig, cwd: string | undefined): {
  executable: string;
  cwd: string;
} {
  if (!existsSync(target.executable)) {
    throw new BridgeError(
      "TARGET_UNAVAILABLE",
      `Claude CLI executable not found at "${target.executable}".`,
      "Configure targets.<id>.executable with the absolute path to your local claude binary.",
    );
  }
  const executable = realpathSync(target.executable);
  if (!cwd) {
    throw new BridgeError(
      "INVALID_INPUT",
      `Claude CLI target "${target.targetId}" requires a project working directory (target.cwd, gitContext.localRepoPath, or worktreeName).`,
    );
  }
  if (!existsSync(cwd)) {
    throw new BridgeError(
      "INVALID_INPUT",
      `Working directory "${cwd}" for Claude CLI target "${target.targetId}" does not exist.`,
    );
  }
  const resolvedCwd = realpathSync(cwd);
  if (!statSync(resolvedCwd).isDirectory() || parse(resolvedCwd).root === resolvedCwd) {
    throw new BridgeError(
      "INVALID_INPUT",
      `Working directory "${resolvedCwd}" must be a project folder, not a volume root.`,
    );
  }
  return { executable, cwd: resolvedCwd };
}

export class ClaudeCliTransportAdapter implements TransportAdapter<ClaudeCliTargetConfig> {
  readonly transport = "claude-cli" as const;
  readonly supportsLocalWorktree = true;
  private readonly launchWorker: ClaudeCliWorkerLauncher;

  constructor(launchWorker: ClaudeCliWorkerLauncher = defaultLaunchWorker) {
    this.launchWorker = launchWorker;
  }

  buildRemoteSessionKey(target: ClaudeCliTargetConfig, handoffId: string, mode?: HandoffMode): string {
    const hash = computeBaseProfileHash(target, mode);
    return `claude-cli:${target.targetId}:${hash}:${effectivePermissionMode(target)}#${handoffId}`;
  }

  matchesSession(session: SessionRecord, target: ClaudeCliTargetConfig): boolean {
    const parsed = parseSessionKey(session.remoteSessionKey);
    if (!parsed) return false;
    if (parsed.targetId !== target.targetId || parsed.handoffId !== session.handoffId) {
      return false;
    }
    if (parsed.profileHash !== computeBaseProfileHash(target, session.mode)) {
      return false;
    }
    // Preserve pinned permission mode semantics: an older acceptEdits job remains resumable
    // under acceptEdits even if target defaults to bypassPermissions, while a target narrowed
    // to acceptEdits must never resume a previously bypassPermissions-pinned handoff.
    const currentMode = effectivePermissionMode(target);
    if (currentMode === "acceptEdits" && parsed.pinnedMode !== "acceptEdits") {
      return false;
    }
    return true;
  }

  async preflight(
    target: ClaudeCliTargetConfig,
    params: { targetId: string; repoId?: string; issueQuery?: string },
    ctx: TransportHostContext,
  ): Promise<PreflightResult> {
    let targetHealthy = false;
    let remediation: string | undefined;

    if (!existsSync(target.executable)) {
      remediation = `Claude CLI executable not found at "${target.executable}".`;
    } else if (target.cwd && (!existsSync(target.cwd) || !statSync(target.cwd).isDirectory())) {
      remediation = `Configured cwd "${target.cwd}" is missing or not a directory.`;
    } else {
      const versionArgs = [...(target.executableArgs ?? []), "--version"];
      targetHealthy = await new Promise<boolean>((resolveCheck) => {
        execFile(
          target.executable,
          versionArgs,
          { windowsHide: true, timeout: Math.min(target.rpcTimeoutMs ?? 10_000, 15_000) },
          (err) => {
            if (err) {
              remediation = `Failed to invoke Claude CLI (${err.message}).`;
              resolveCheck(false);
            } else {
              resolveCheck(true);
            }
          },
        );
      });
    }

    return {
      targetId: params.targetId,
      transport: "claude-cli",
      gatewayHealthy: false,
      targetHealthy,
      authReady: targetHealthy,
      agentFound: targetHealthy,
      availableAgentIds: targetHealthy ? ["claude-cli"] : [],
      rivalPullRequests: await ctx.githubReconciler.findRivalPullRequests(params),
      ...(remediation ? { remediation } : {}),
    };
  }

  async attachTurn(
    session: SessionRecord,
    turn: TurnRecord,
    target: ClaudeCliTargetConfig,
    waitBudgetMs: number,
    ctx: TransportHostContext,
  ): Promise<HandoffResultEnvelopeV2> {
    const dbPath = join(ctx.config.dataDir, "bridge-state.sqlite");
    const parsedKey = parseSessionKey(session.remoteSessionKey);
    const pinnedMode: ClaudeCliPermissionMode = parsedKey?.pinnedMode ?? effectivePermissionMode(target);
    const remoteSessionKey =
      session.remoteSessionKey ?? this.buildRemoteSessionKey(target, session.handoffId, session.mode);
    const staleHeartbeatMs = target.staleHeartbeatMs ?? DEFAULT_STALE_HEARTBEAT_MS;
    const deadline = Date.now() + waitBudgetMs;

    if (!turn.runId) {
      if (turn.dispatchState !== "prepared") {
        const errorText =
          "Claude CLI turn was interrupted before dispatch completion; refusing automatic replay to prevent duplicate execution.";
        ctx.store.markTurnUncertain({
          handoffId: session.handoffId,
          turnId: turn.turnId,
          errorText,
          observed: buildUncertainObserved(ctx, session.handoffId, errorText, {
            phase: "in_flight",
            sent: "unknown",
            category: "provider_error",
            retrySafe: false,
            summary: errorText,
            remediation:
              "Inspect the target working directory and Claude session before continuing, then call bridge_handoff_reconcile if safe.",
          }),
          now: new Date().toISOString(),
        });
        return ctx.buildRunningOrUncertainResult(
          ctx.requireSession(session.handoffId),
          ctx.requireLatestTurn(session.handoffId),
        );
      }

      const rawCwd = ctx.resolveExecutionCwd(session, target.cwd);
      const { executable, cwd } = validateExecutableAndCwd(target, rawCwd);
      const cliSessionId = session.remoteSessionId ?? randomUUID();
      if (!session.remoteSessionId) {
        ctx.store.bindRemoteSessionId(session.handoffId, cliSessionId, new Date().toISOString());
      }

      const nowMs = Date.now();
      const spec: ClaudeCliWorkerSpec = {
        kind: "claude_cli_worker",
        version: 1,
        cliSessionId,
        turnNumber: turn.turnNumber,
        executable,
        ...(target.executableArgs ? { executableArgs: [...target.executableArgs] } : {}),
        cwd,
        permissionMode: pinnedMode,
        ...(isArtifactMode(session.mode)
          ? {
              tools: artifactModeTools(target, session.mode),
              attestTools: true,
              maxReplyBytes: MAX_ARTIFACT_REPLY_BYTES,
            }
          : { tools: normalizeTools(target.tools) }),
        ...(target.model ? { model: target.model } : {}),
        ...(target.effort ? { effort: target.effort } : {}),
        safeMode: target.safeMode ?? true,
        strictMcpConfig: target.strictMcpConfig ?? true,
        disableSlashCommands: target.disableSlashCommands ?? true,
        workerStatus: "queued",
        queuedAt: nowMs,
        heartbeatAt: nowMs,
      };

      ctx.store.updateTurnCreateParams(
        session.handoffId,
        turn.turnId,
        JSON.stringify(spec),
        new Date().toISOString(),
      );

      if (!ctx.store.claimDispatch(session.handoffId, turn.turnId)) {
        return ctx.buildRunningOrUncertainResult(
          ctx.requireSession(session.handoffId),
          ctx.requireLatestTurn(session.handoffId),
        );
      }

      const runId = `claude-cli:${turn.idempotencyKey}`;
      ctx.store.recordDispatched({
        handoffId: session.handoffId,
        turnId: turn.turnId,
        remoteSessionKey,
        remoteSessionId: cliSessionId,
        runId,
        now: new Date().toISOString(),
      });

      try {
        await this.launchWorker(dbPath, session.handoffId, turn.turnId);
      } catch (err) {
        const msg = `Failed to launch detached Claude CLI worker: ${err instanceof Error ? err.message : String(err)}`;
        return await ctx.finalizeSettledTurn({
          session: ctx.requireSession(session.handoffId),
          turn: ctx.requireLatestTurn(session.handoffId),
          runFailedError: msg,
          claudeCliObserved: buildObservedMeta(cliSessionId, pinnedMode, false),
          deliveryDiagnosis: {
            phase: "pre_send",
            sent: "no",
            category: "provider_error",
            retrySafe: true,
            summary: msg,
            remediation: "Check Node runtime and Claude CLI executable permissions, then retry with a fresh request.",
          },
        });
      }
    }

    for (;;) {
      const activeSession = ctx.requireSession(session.handoffId);
      const activeTurn = ctx.requireLatestTurn(session.handoffId);
      if (!activeTurn.runId) {
        return ctx.buildRunningOrUncertainResult(activeSession, activeTurn);
      }
      const spec = parseClaudeCliWorkerSpec(activeTurn.createParamsJson);
      const cliSessionId = spec?.cliSessionId ?? activeSession.remoteSessionId ?? activeTurn.turnId;
      const effectiveMode = spec?.permissionMode ?? pinnedMode;

      if (!spec) {
        const errorText =
          "Claude CLI worker metadata is unavailable; refusing automatic replay to prevent duplicate execution.";
        ctx.store.markTurnUncertain({
          handoffId: activeSession.handoffId,
          turnId: activeTurn.turnId,
          errorText,
          observed: buildUncertainObserved(ctx, activeSession.handoffId, errorText, {
            phase: "in_flight",
            sent: "unknown",
            category: "provider_error",
            retrySafe: false,
            summary: errorText,
          }),
          now: new Date().toISOString(),
        });
        return ctx.buildRunningOrUncertainResult(
          ctx.requireSession(activeSession.handoffId),
          ctx.requireLatestTurn(activeSession.handoffId),
        );
      }

      if (spec.workerStatus === "completed") {
        return await ctx.finalizeSettledTurn({
          session: activeSession,
          turn: activeTurn,
          terminalReplyText: spec.replyText,
          claudeCliObserved: buildObservedMeta(
            cliSessionId,
            effectiveMode,
            spec.verifiedInit === true,
            spec.permissionDenials,
            spec.toolsAttested ? spec.tools : undefined,
          ),
        });
      }

      if (spec.workerStatus === "failed") {
        const errMsg = spec.errorText ?? "Claude CLI turn failed without a verified response.";
        return await ctx.finalizeSettledTurn({
          session: activeSession,
          turn: activeTurn,
          runFailedError: errMsg,
          claudeCliObserved: buildObservedMeta(
            cliSessionId,
            effectiveMode,
            spec.verifiedInit === true,
            spec.permissionDenials,
            spec.toolsAttested ? spec.tools : undefined,
          ),
          deliveryDiagnosis: classifyFailureDiagnosis(
            errMsg,
            spec.verifiedInit === true,
            spec.permissionDenials,
          ),
        });
      }

      if (spec.workerStatus === "stopped") {
        ctx.store.markAborted(
          activeSession.handoffId,
          activeTurn.turnId,
          "Claude CLI turn was stopped.",
          new Date().toISOString(),
          activeTurn.dispatchState,
        );
        return ctx.buildEnvelopeFromRecords(
          ctx.requireSession(activeSession.handoffId),
          ctx.requireLatestTurn(activeSession.handoffId),
        );
      }

      const heartbeatAge = Date.now() - spec.heartbeatAt;
      let workerDead = false;
      if (
        spec.workerStatus === "running" &&
        spec.workerPid &&
        spec.childPid &&
        heartbeatAge > DEAD_WORKER_GRACE_MS &&
        isDead(spec.workerPid) &&
        isDead(spec.childPid)
      ) {
        // The worker may have saved its result and exited since this turn was read.
        const fresh = parseClaudeCliWorkerSpec(ctx.requireLatestTurn(session.handoffId).createParamsJson);
        if (fresh?.workerStatus !== "running") continue;
        workerDead = true;
      }

      if (workerDead || heartbeatAge > staleHeartbeatMs) {
        const errorText = workerDead
          ? "Claude CLI detached worker and its Claude process both exited without recording a result; refusing automatic replay."
          : "Claude CLI detached worker heartbeat went stale; refusing automatic replay. Inspect local state or re-attach if the worker recovers.";
        ctx.store.markTurnUncertain({
          handoffId: activeSession.handoffId,
          turnId: activeTurn.turnId,
          errorText,
          observed: buildUncertainObserved(ctx, activeSession.handoffId, errorText, {
            phase: "in_flight",
            sent: "unknown",
            category: workerDead ? "provider_error" : "timeout",
            retrySafe: false,
            summary: errorText,
            remediation: `Inspect workspace and session (${buildDesktopResumeCommand(cliSessionId)}), then call bridge_handoff_reconcile if no worker is running.`,
          }),
          now: new Date().toISOString(),
        });
        return ctx.buildRunningOrUncertainResult(
          ctx.requireSession(activeSession.handoffId),
          ctx.requireLatestTurn(activeSession.handoffId),
        );
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        return ctx.buildRunningOrUncertainResult(activeSession, activeTurn);
      }
      await delay(Math.min(150, remaining));
    }
  }

  async abortTurn(
    session: SessionRecord,
    turn: TurnRecord,
    _target: ClaudeCliTargetConfig,
    params: { reason?: string },
    ctx: TransportHostContext,
  ): Promise<HandoffResultEnvelopeV2> {
    if (!session.remoteSessionKey || !turn.runId) {
      throw new BridgeError(
        "RECONCILIATION_UNCERTAIN",
        "Cannot abort without an accepted run ID. Attach to this handoff to reconcile its submission.",
      );
    }
    ctx.store.markAborted(
      session.handoffId,
      turn.turnId,
      params.reason ?? "Aborted by local orchestrator.",
      new Date().toISOString(),
      turn.dispatchState,
    );
    // Allow the detached worker a brief window to observe lifecycle_status='aborted' and
    // terminate its child process tree cleanly, falling back to direct PID termination.
    const stopDeadline = Date.now() + 1_200;
    let latestSpec = parseClaudeCliWorkerSpec(ctx.requireLatestTurn(session.handoffId).createParamsJson);
    while (
      latestSpec &&
      (latestSpec.workerStatus === "queued" || latestSpec.workerStatus === "running") &&
      Date.now() < stopDeadline
    ) {
      if (latestSpec.childPid) {
        killPidBestEffort(latestSpec.childPid);
      }
      await delay(80);
      latestSpec = parseClaudeCliWorkerSpec(ctx.requireLatestTurn(session.handoffId).createParamsJson);
    }
    if (
      latestSpec &&
      (latestSpec.workerStatus === "queued" || latestSpec.workerStatus === "running")
    ) {
      if (latestSpec.childPid) killPidBestEffort(latestSpec.childPid);
      if (latestSpec.workerPid) killPidBestEffort(latestSpec.workerPid);
    }
    return ctx.buildEnvelopeFromRecords(
      ctx.requireSession(session.handoffId),
      ctx.requireLatestTurn(session.handoffId),
    );
  }

  async close(): Promise<void> {
    // Detached Claude CLI workers are intentionally independent of the MCP server lifecycle.
  }
}
