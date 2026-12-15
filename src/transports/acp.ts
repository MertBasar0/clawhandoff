import { createHash } from "node:crypto";
import { AcpSessionClient, resolveAcpLaunchCommand } from "../acp-client.js";
import { receiverRootsPin, validateReceiverRoots } from "../receiver-sandbox.js";
import {
  BridgeError,
  type AcpTargetConfig,
  type HandoffResultEnvelopeV2,
  type PreflightResult,
  type SessionRecord,
  type TurnRecord,
} from "../types.js";
import { buildUncertainObserved, type TransportAdapter, type TransportHostContext } from "./types.js";

export class AcpTransportAdapter implements TransportAdapter<AcpTargetConfig> {
  readonly transport = "acp" as const;
  readonly supportsLocalWorktree = true;
  private readonly clients = new Map<string, AcpSessionClient>();

  private scopedTargetKey(target: AcpTargetConfig): string {
    let pin: string;
    try {
      pin = receiverRootsPin(target.receiverWriteRoots!, target.cwd!);
    } catch (err) {
      throw new BridgeError(
        "INVALID_CONTRACT_CONFLICT",
        err instanceof Error ? err.message : String(err),
      );
    }
    const identity = createHash("sha256")
      .update(
        JSON.stringify([
          target.targetId,
          target.command,
          target.args,
          target.agent,
          target.modeId,
          target.model,
          target.permissionMode,
        ]),
      )
      .digest("hex");
    return `scoped:${identity}:${pin}`;
  }

  private getClient(target: AcpTargetConfig, session?: SessionRecord): AcpSessionClient {
    const pin = target.receiverWriteRoots
      ? /^acp:scoped:[a-f0-9]{64}:([a-f0-9]{64})#/.exec(session?.remoteSessionKey ?? "")?.[1]
      : undefined;
    if (target.receiverWriteRoots && !pin) {
      throw new BridgeError(
        "INVALID_CONTRACT_CONFLICT",
        "Scoped launch requires a durable receiver directory identity.",
      );
    }
    const key = JSON.stringify([
      target.targetId,
      target.agent,
      target.command,
      target.args,
      target.cwd,
      target.model,
      target.modeId,
      target.permissionMode,
      pin,
    ]);
    let client = this.clients.get(key);
    if (!client) {
      client = new AcpSessionClient(target, pin);
      this.clients.set(key, client);
    }
    return client;
  }

  buildRemoteSessionKey(target: AcpTargetConfig, handoffId: string): string {
    const route = target.receiverWriteRoots
      ? this.scopedTargetKey(target)
      : resolveAcpLaunchCommand(target).agentLabel;
    return `acp:${route}#${handoffId}`;
  }

  matchesSession(session: SessionRecord, target: AcpTargetConfig): boolean {
    return session.remoteSessionKey === this.buildRemoteSessionKey(target, session.handoffId);
  }

  async preflight(
    target: AcpTargetConfig,
    params: { targetId: string; repoId?: string; issueQuery?: string },
    ctx: TransportHostContext,
  ): Promise<PreflightResult> {
    if (target.receiverWriteRoots) {
      try {
        validateReceiverRoots(target.receiverWriteRoots);
      } catch (err) {
        throw new BridgeError(
          "INVALID_CONTRACT_CONFLICT",
          err instanceof Error ? err.message : String(err),
        );
      }
      return {
        targetId: params.targetId,
        transport: "acp",
        gatewayHealthy: false,
        agentFound: false,
        authReady: false,
        targetHealthy: false,
        availableAgentIds: [],
        rivalPullRequests: [],
        remediation:
          "Configured offline receiver. Runtime readiness is checked at start of a write-scoped task.",
      };
    }
    let targetHealthy = false;
    let authReady = false;
    let availableAgentIds: string[] = [];
    let remediation: string | undefined;
    try {
      const status = await this.getClient(target).preflight();
      targetHealthy = status.healthy;
      authReady = status.authReady;
      availableAgentIds = [status.agentLabel];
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
      transport: "acp",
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
    target: AcpTargetConfig,
    waitBudgetMs: number,
    ctx: TransportHostContext,
  ): Promise<HandoffResultEnvelopeV2> {
    const client = this.getClient(target, session);
    const deadline = Date.now() + waitBudgetMs;
    const cwd = ctx.resolveExecutionCwd(session, target.cwd);
    const remoteSessionKey = session.remoteSessionKey ?? this.buildRemoteSessionKey(target, session.handoffId);

    if (!turn.runId) {
      if (turn.dispatchState !== "prepared") {
        const errorText =
          "ACP stdio turn was interrupted before dispatch completion; refusing automatic replay to prevent duplicate execution.";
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
              "Inspect local repository state and call bridge_handoff_reconcile if no duplicate work ran.",
          }),
          now: new Date().toISOString(),
        });
        return ctx.buildRunningOrUncertainResult(
          ctx.requireSession(session.handoffId),
          ctx.requireLatestTurn(session.handoffId),
        );
      }

      const sessionId = await client.ensureSession({ sessionId: session.remoteSessionId, cwd });
      if (!session.remoteSessionId) {
        ctx.store.bindRemoteSessionId(session.handoffId, sessionId, new Date().toISOString());
      }
      if (!ctx.store.claimDispatch(session.handoffId, turn.turnId)) {
        return ctx.buildRunningOrUncertainResult(
          ctx.requireSession(session.handoffId),
          ctx.requireLatestTurn(session.handoffId),
        );
      }
      const runId = `acp:${turn.idempotencyKey}`;
      await client.startPrompt({
        sessionId,
        runId,
        promptText: turn.promptText,
        cwd,
      });
      ctx.store.recordDispatched({
        handoffId: session.handoffId,
        turnId: turn.turnId,
        remoteSessionKey,
        remoteSessionId: sessionId,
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
      const obs = await client.waitPromptSlice(activeTurn.runId, sliceMs);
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
          "ACP prompt was cancelled.",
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
          "ACP client restarted while prompt was active; inspect local repository state before continuing.";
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
              "Inspect local repository state and call bridge_handoff_reconcile before continuing.",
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
    target: AcpTargetConfig,
    params: { reason?: string },
    ctx: TransportHostContext,
  ): Promise<HandoffResultEnvelopeV2> {
    if (!session.remoteSessionKey || !turn.runId) {
      throw new BridgeError(
        "RECONCILIATION_UNCERTAIN",
        "Cannot abort without an accepted run ID. Attach to this handoff to reconcile its submission.",
      );
    }
    if (!session.remoteSessionId || !(await this.getClient(target, session).cancelPrompt(session.remoteSessionId, turn.runId))) {
      throw new BridgeError(
        "RECONCILIATION_UNCERTAIN",
        "ACP agent did not confirm prompt cancellation. Attach to observe its outcome.",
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
