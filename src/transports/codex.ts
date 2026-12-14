import { CodexAppServerClient } from "../codex-client.js";
import {
  BridgeError,
  type CodexTargetConfig,
  type HandoffResultEnvelopeV2,
  type PreflightResult,
  type SessionRecord,
  type TurnRecord,
} from "../types.js";
import type { TransportAdapter, TransportHostContext } from "./types.js";

export class CodexTransportAdapter implements TransportAdapter<CodexTargetConfig> {
  readonly transport = "codex" as const;
  readonly supportsLocalWorktree = true;
  private readonly clients = new Map<string, CodexAppServerClient>();

  private getClient(target: CodexTargetConfig): CodexAppServerClient {
    const key = JSON.stringify([
      target.targetId,
      target.command,
      target.args,
      target.cwd,
      target.model,
      target.effort,
      target.approvalPolicy,
      target.sandbox,
    ]);
    let client = this.clients.get(key);
    if (!client) {
      client = new CodexAppServerClient(target);
      this.clients.set(key, client);
    }
    return client;
  }

  buildRemoteSessionKey(target: CodexTargetConfig, handoffId: string): string {
    return `codex:${target.targetId}#${handoffId}`;
  }

  matchesSession(session: SessionRecord, target: CodexTargetConfig): boolean {
    return session.remoteSessionKey === this.buildRemoteSessionKey(target, session.handoffId);
  }

  async preflight(
    target: CodexTargetConfig,
    params: { targetId: string; repoId?: string; issueQuery?: string },
    ctx: TransportHostContext,
  ): Promise<PreflightResult> {
    const status = await this.getClient(target).preflight();
    return {
      targetId: params.targetId,
      transport: "codex",
      gatewayHealthy: false,
      targetHealthy: status.healthy,
      authReady: status.authReady,
      agentFound: status.healthy,
      availableAgentIds: ["codex"],
      rivalPullRequests: await ctx.githubReconciler.findRivalPullRequests(params),
      ...(status.remediation ? { remediation: status.remediation } : {}),
    };
  }

  async attachTurn(
    session: SessionRecord,
    turn: TurnRecord,
    target: CodexTargetConfig,
    waitBudgetMs: number,
    ctx: TransportHostContext,
  ): Promise<HandoffResultEnvelopeV2> {
    const client = this.getClient(target);
    const deadline = Date.now() + waitBudgetMs;
    const cwd = ctx.resolveExecutionCwd(session, target.cwd);
    const remoteSessionKey = session.remoteSessionKey ?? this.buildRemoteSessionKey(target, session.handoffId);

    if (!turn.runId) {
      if (turn.dispatchState !== "prepared") {
        if (!session.remoteSessionId) {
          ctx.store.markTurnUncertain({
            handoffId: session.handoffId,
            turnId: turn.turnId,
            errorText: "Codex handoff was interrupted before a thread ID was recorded.",
            now: new Date().toISOString(),
          });
          return ctx.buildRunningOrUncertainResult(
            ctx.requireSession(session.handoffId),
            ctx.requireLatestTurn(session.handoffId),
          );
        }
        const found = await client.findTurnByClientMessageId({
          threadId: session.remoteSessionId,
          clientUserMessageId: turn.idempotencyKey,
          cwd,
        });
        if (!found) {
          ctx.store.markTurnUncertain({
            handoffId: session.handoffId,
            turnId: turn.turnId,
            errorText: "Codex thread has no matching turn for this submission's clientUserMessageId.",
            now: new Date().toISOString(),
          });
          return ctx.buildRunningOrUncertainResult(
            ctx.requireSession(session.handoffId),
            ctx.requireLatestTurn(session.handoffId),
          );
        }
        ctx.store.recordDispatched({
          handoffId: session.handoffId,
          turnId: turn.turnId,
          remoteSessionKey,
          remoteSessionId: session.remoteSessionId,
          runId: found.turnId,
          now: new Date().toISOString(),
        });
      } else {
        const threadId = await client.ensureThread({ threadId: session.remoteSessionId, cwd });
        if (!session.remoteSessionId) {
          ctx.store.bindRemoteSessionId(session.handoffId, threadId, new Date().toISOString());
        }
        if (!ctx.store.claimDispatch(session.handoffId, turn.turnId)) {
          return ctx.buildRunningOrUncertainResult(
            ctx.requireSession(session.handoffId),
            ctx.requireLatestTurn(session.handoffId),
          );
        }
        try {
          const started = await client.startTurn({
            threadId,
            clientUserMessageId: turn.idempotencyKey,
            promptText: turn.promptText,
            cwd,
          });
          ctx.store.recordDispatched({
            handoffId: session.handoffId,
            turnId: turn.turnId,
            remoteSessionKey,
            remoteSessionId: threadId,
            runId: started.turnId,
            now: new Date().toISOString(),
          });
        } catch (err) {
          if (!(err instanceof BridgeError)) throw err;
          ctx.store.markTurnUncertain({
            handoffId: session.handoffId,
            turnId: turn.turnId,
            errorText: err.message,
            now: new Date().toISOString(),
          });
          if (err.code === "AUTH_LOGIN_REQUIRED") throw err;
          return ctx.buildRunningOrUncertainResult(
            ctx.requireSession(session.handoffId),
            ctx.requireLatestTurn(session.handoffId),
          );
        }
      }
    }

    const activeSession = ctx.requireSession(session.handoffId);
    const activeTurn = ctx.requireLatestTurn(session.handoffId);
    if (!activeTurn.runId || !activeSession.remoteSessionId) {
      return ctx.buildRunningOrUncertainResult(activeSession, activeTurn);
    }

    do {
      const remaining = deadline - Date.now();
      const sliceMs = waitBudgetMs === 0 ? 50 : Math.max(50, Math.min(25_000, remaining));
      const obs = await client.waitTurnSlice({
        threadId: activeSession.remoteSessionId,
        turnId: activeTurn.runId,
        sliceMs,
        cwd,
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
        });
      }
      if (obs.state === "interrupted") {
        ctx.store.markAborted(
          activeSession.handoffId,
          activeTurn.turnId,
          "Codex turn was interrupted.",
          new Date().toISOString(),
          activeTurn.dispatchState,
        );
        return ctx.buildEnvelopeFromRecords(
          ctx.requireSession(activeSession.handoffId),
          ctx.requireLatestTurn(activeSession.handoffId),
        );
      }
      if (obs.state === "not_found") {
        ctx.store.markTurnUncertain({
          handoffId: activeSession.handoffId,
          turnId: activeTurn.turnId,
          errorText: "Codex app-server no longer has a record of this turn ID.",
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
    target: CodexTargetConfig,
    params: { reason?: string },
    ctx: TransportHostContext,
  ): Promise<HandoffResultEnvelopeV2> {
    if (!session.remoteSessionKey || !turn.runId) {
      throw new BridgeError(
        "RECONCILIATION_UNCERTAIN",
        "Cannot abort without an accepted run ID. Attach to this handoff to reconcile its submission.",
      );
    }
    if (
      !session.remoteSessionId ||
      !(await this.getClient(target).interruptTurn(
        session.remoteSessionId,
        turn.runId,
        ctx.resolveExecutionCwd(session, target.cwd),
      ))
    ) {
      throw new BridgeError(
        "RECONCILIATION_UNCERTAIN",
        "Codex app-server did not confirm turn interruption. Attach to observe its outcome.",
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
