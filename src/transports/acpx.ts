import { AcpxSessionClient } from "../acpx-client.js";
import { loadAcpxRuntimeModule, type AcpxModuleLoader } from "../acpx-loader.js";
import {
  BridgeError,
  type AcpxTargetConfig,
  type HandoffResultEnvelopeV2,
  type PreflightResult,
  type SessionRecord,
  type TurnRecord,
} from "../types.js";
import { buildUncertainObserved, type TransportAdapter, type TransportHostContext } from "./types.js";

export class AcpxTransportAdapter implements TransportAdapter<AcpxTargetConfig> {
  readonly transport = "acpx" as const;
  readonly supportsLocalWorktree = true;
  private readonly clients = new Map<string, AcpxSessionClient>();
  private readonly loader: AcpxModuleLoader;

  constructor(loader: AcpxModuleLoader = loadAcpxRuntimeModule) {
    this.loader = loader;
  }

  private getClient(target: AcpxTargetConfig): AcpxSessionClient {
    const key = JSON.stringify([
      target.targetId,
      target.agent,
      target.command,
      target.args,
      target.sessionName,
      target.cwd,
      target.model,
      target.modeId,
      target.permissionMode,
      target.nonInteractivePermissions,
      target.acpxRuntimePath,
      target.rpcTimeoutMs,
      target.ttlMs,
    ]);
    let client = this.clients.get(key);
    if (!client) {
      client = new AcpxSessionClient(target, this.loader);
      this.clients.set(key, client);
    }
    return client;
  }

  buildRemoteSessionKey(target: AcpxTargetConfig, handoffId: string): string {
    return target.sessionName
      ? `acpx:${target.agent}:${target.sessionName}#${handoffId}`
      : `acpx:${target.agent}#${handoffId}`;
  }

  matchesSession(session: SessionRecord, target: AcpxTargetConfig): boolean {
    return session.remoteSessionKey === this.buildRemoteSessionKey(target, session.handoffId);
  }

  async preflight(
    target: AcpxTargetConfig,
    params: { targetId: string; repoId?: string; issueQuery?: string },
    ctx: TransportHostContext,
  ): Promise<PreflightResult> {
    let targetHealthy = false;
    let authReady = false;
    let availableAgentIds: string[] = [];
    let remediation: string | undefined;
    try {
      const status = await this.getClient(target).preflight();
      targetHealthy = status.healthy;
      authReady = status.authReady;
      availableAgentIds = status.availableAgentIds;
      remediation = status.remediation;
    } catch (err) {
      if (err instanceof BridgeError && err.code === "AUTH_LOGIN_REQUIRED") {
        targetHealthy = false;
        authReady = false;
        remediation = err.remediation ?? err.message;
      } else {
        throw err;
      }
    }
    return {
      targetId: params.targetId,
      transport: "acpx",
      gatewayHealthy: false,
      targetHealthy,
      authReady,
      agentFound: targetHealthy,
      availableAgentIds,
      rivalPullRequests: await ctx.githubReconciler.findRivalPullRequests(params),
      ...(remediation ? { remediation } : {}),
    };
  }

  async attachTurn(
    session: SessionRecord,
    turn: TurnRecord,
    target: AcpxTargetConfig,
    waitBudgetMs: number,
    ctx: TransportHostContext,
  ): Promise<HandoffResultEnvelopeV2> {
    const client = this.getClient(target);
    const deadline = Date.now() + waitBudgetMs;
    const cwd = ctx.resolveExecutionCwd(session, target.cwd);
    const remoteSessionKey = session.remoteSessionKey ?? this.buildRemoteSessionKey(target, session.handoffId);

    if (!turn.runId) {
      if (turn.dispatchState !== "prepared") {
        const errorText =
          "acpx turn was interrupted before dispatch completion; refusing automatic replay to prevent duplicate execution.";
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
              "Inspect the acpx session journal and local repository state, then call bridge_handoff_reconcile if safe.",
          }),
          now: new Date().toISOString(),
        });
        return ctx.buildRunningOrUncertainResult(
          ctx.requireSession(session.handoffId),
          ctx.requireLatestTurn(session.handoffId),
        );
      }

      const handle = await client.ensureSession({
        sessionKey: remoteSessionKey,
        cwd,
      });
      const remoteSessionId =
        handle.acpxRecordId ?? handle.backendSessionId ?? handle.runtimeSessionName;
      if (!session.remoteSessionId && remoteSessionId) {
        ctx.store.bindRemoteSessionId(session.handoffId, remoteSessionId, new Date().toISOString());
      }
      if (!ctx.store.claimDispatch(session.handoffId, turn.turnId)) {
        return ctx.buildRunningOrUncertainResult(
          ctx.requireSession(session.handoffId),
          ctx.requireLatestTurn(session.handoffId),
        );
      }
      const runId = `acpx:${turn.idempotencyKey}`;
      await client.startTurn({
        handle,
        runId,
        promptText: turn.promptText,
      });
      ctx.store.recordDispatched({
        handoffId: session.handoffId,
        turnId: turn.turnId,
        remoteSessionKey,
        remoteSessionId,
        runId,
        now: new Date().toISOString(),
      });
    }

    const activeSession = ctx.requireSession(session.handoffId);
    const activeTurn = ctx.requireLatestTurn(session.handoffId);
    if (!activeTurn.runId) {
      return ctx.buildRunningOrUncertainResult(activeSession, activeTurn);
    }

    do {
      const remaining = deadline - Date.now();
      const sliceMs = waitBudgetMs === 0 ? 50 : Math.max(50, Math.min(25_000, remaining));
      const obs = await client.waitTurnSlice({
        sessionKey: remoteSessionKey,
        cwd,
        runId: activeTurn.runId,
        sliceMs,
      });
      if (obs.state === "completed") {
        return await ctx.finalizeSettledTurn({
          session: activeSession,
          turn: activeTurn,
          terminalReplyText: obs.replyText,
        });
      }
      if (obs.state === "failed") {
        return await ctx.finalizeSettledTurn({
          session: activeSession,
          turn: activeTurn,
          runFailedError: obs.errorMessage,
          deliveryDiagnosis: {
            phase: "post_send",
            sent: "yes",
            category: /auth|login|credential|unauthorized/i.test(obs.errorMessage)
              ? "auth"
              : /timed? ?out/i.test(obs.errorMessage)
                ? "timeout"
                : "provider_error",
            retrySafe: false,
            summary: obs.errorMessage,
          },
        });
      }
      if (obs.state === "cancelled") {
        ctx.store.markAborted(
          activeSession.handoffId,
          activeTurn.turnId,
          "acpx prompt was cancelled.",
          new Date().toISOString(),
          activeTurn.dispatchState,
        );
        return ctx.buildEnvelopeFromRecords(
          ctx.requireSession(activeSession.handoffId),
          ctx.requireLatestTurn(activeSession.handoffId),
        );
      }
      if (obs.state === "not_found") {
        const errorText =
          "acpx shared session journal has no active or completed record for this turn; inspect local repository state before continuing.";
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
            remediation:
              "Inspect local repository state and acpx session journal, then call bridge_handoff_reconcile if safe.",
          }),
          now: new Date().toISOString(),
        });
        return ctx.buildRunningOrUncertainResult(
          ctx.requireSession(activeSession.handoffId),
          ctx.requireLatestTurn(activeSession.handoffId),
        );
      }
    } while (Date.now() < deadline);

    return ctx.buildRunningOrUncertainResult(activeSession, activeTurn);
  }

  async abortTurn(
    session: SessionRecord,
    turn: TurnRecord,
    target: AcpxTargetConfig,
    params: { reason?: string },
    ctx: TransportHostContext,
  ): Promise<HandoffResultEnvelopeV2> {
    if (!session.remoteSessionKey || !turn.runId) {
      throw new BridgeError(
        "RECONCILIATION_UNCERTAIN",
        "Cannot abort without an accepted run ID. Attach to this handoff to reconcile its submission.",
      );
    }
    const cwd = ctx.resolveExecutionCwd(session, target.cwd);
    const cancelled = await this.getClient(target).cancelTurn({
      sessionKey: session.remoteSessionKey,
      cwd,
      runId: turn.runId,
      reason: params.reason,
    });
    if (!cancelled) {
      throw new BridgeError(
        "RECONCILIATION_UNCERTAIN",
        "acpx runtime did not confirm prompt cancellation. Attach to observe its outcome.",
      );
    }
    ctx.store.markAborted(
      session.handoffId,
      turn.turnId,
      params.reason ?? "Aborted by local orchestrator.",
      new Date().toISOString(),
      turn.dispatchState,
    );
    return ctx.buildEnvelopeFromRecords(
      ctx.requireSession(session.handoffId),
      ctx.requireLatestTurn(session.handoffId),
    );
  }

  async close(): Promise<void> {
    await Promise.all([...this.clients.values()].map((client) => client.close()));
    this.clients.clear();
  }
}
