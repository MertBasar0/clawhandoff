import { setTimeout as delay } from "node:timers/promises";
import { A2AClient, type A2ATurnObservation } from "../a2a-client.js";
import { normalizeA2ABaseUrl } from "../config.js";
import {
  BridgeError,
  type A2ATargetConfig,
  type DeliveryDiagnosis,
  type HandoffResultEnvelopeV2,
  type PreflightResult,
  type SessionRecord,
  type TurnRecord,
} from "../types.js";
import { buildUncertainObserved, type TransportAdapter, type TransportHostContext } from "./types.js";

export class A2ATransportAdapter implements TransportAdapter<A2ATargetConfig> {
  readonly transport = "a2a" as const;
  readonly supportsLocalWorktree = false;
  private readonly clients = new Map<string, A2AClient>();

  private getClient(target: A2ATargetConfig): A2AClient {
    const key = JSON.stringify([
      normalizeA2ABaseUrl(target.url),
      target.agentCardPath,
      target.protocolVersion,
      target.streaming,
      target.requestedExtensions,
      target.requiredExtensions,
      target.authTokenEnvVar,
      target.authHeaderName,
      target.headers,
    ]);
    let client = this.clients.get(key);
    if (!client) {
      client = new A2AClient(target);
      this.clients.set(key, client);
    }
    return client;
  }

  buildRemoteSessionKey(target: A2ATargetConfig, handoffId: string): string {
    return `a2a:${normalizeA2ABaseUrl(target.url)}#${handoffId}`;
  }

  initialRemoteSessionUrl(target: A2ATargetConfig): string {
    return normalizeA2ABaseUrl(target.url);
  }

  matchesSession(session: SessionRecord, target: A2ATargetConfig): boolean {
    return session.remoteSessionKey === this.buildRemoteSessionKey(target, session.handoffId);
  }

  async preflight(
    target: A2ATargetConfig,
    params: { targetId: string; repoId?: string; issueQuery?: string },
    ctx: TransportHostContext,
  ): Promise<PreflightResult> {
    const client = this.getClient(target);
    let targetHealthy = false;
    let authReady = false;
    let agentCard: PreflightResult["agentCard"];
    let availableAgentIds: string[] = [];
    let remediation: string | undefined;
    try {
      const card = await client.discoverAgentCard(true);
      targetHealthy = true;
      authReady = true;
      agentCard = card;
      availableAgentIds = [card.name];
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
      transport: "a2a",
      gatewayHealthy: false,
      targetHealthy,
      authReady,
      agentFound: targetHealthy,
      availableAgentIds,
      ...(agentCard ? { agentCard } : {}),
      rivalPullRequests: await ctx.githubReconciler.findRivalPullRequests(params),
      ...(remediation ? { remediation } : {}),
    };
  }

  async attachTurn(
    session: SessionRecord,
    turn: TurnRecord,
    target: A2ATargetConfig,
    waitBudgetMs: number,
    ctx: TransportHostContext,
  ): Promise<HandoffResultEnvelopeV2> {
    const client = this.getClient(target);
    const deadline = Date.now() + waitBudgetMs;
    const remoteSessionKey = session.remoteSessionKey ?? this.buildRemoteSessionKey(target, session.handoffId);
    const remoteSessionUrl = normalizeA2ABaseUrl(target.url);
    let initialObs: A2ATurnObservation | undefined;

    if (!turn.runId) {
      if (turn.dispatchState !== "prepared") {
        try {
          initialObs = await client.findTaskByMessageId({
            messageId: turn.idempotencyKey,
            contextId: session.remoteSessionId,
          });
        } catch (err) {
          if (err instanceof BridgeError && err.code === "AUTH_LOGIN_REQUIRED") throw err;
        }
        if (!initialObs || initialObs.kind !== "task") {
          const errorText =
            "Cannot confirm A2A submission receipt after interrupted dispatch. Inspect the remote A2A agent before continuing.";
          ctx.store.markTurnUncertain({
            handoffId: session.handoffId,
            turnId: turn.turnId,
            errorText,
            observed: buildUncertainObserved(ctx, session.handoffId, errorText, {
              phase: "in_flight",
              sent: "unknown",
              category: "network",
              retrySafe: false,
              summary: errorText,
              remediation:
                "Inspect the remote A2A agent before continuing, then call bridge_handoff_reconcile if no duplicate task exists.",
            }),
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
          remoteSessionId: initialObs.contextId ?? session.remoteSessionId,
          remoteSessionUrl,
          runId: initialObs.taskId,
          now: new Date().toISOString(),
        });
      } else {
        const card = await client.discoverAgentCard();
        const preferSse =
          target.streaming === "sse" || (target.streaming !== "poll" && card.streaming === true);
        if (!ctx.store.claimDispatch(session.handoffId, turn.turnId)) {
          return ctx.buildRunningOrUncertainResult(
            ctx.requireSession(session.handoffId),
            ctx.requireLatestTurn(session.handoffId),
          );
        }
        try {
          if (preferSse) {
            const streamRes = await client.sendMessageStream({
              messageId: turn.idempotencyKey,
              promptText: turn.promptText,
              contextId: session.remoteSessionId,
              handoffId: session.handoffId,
              waitBudgetMs: Math.max(200, deadline - Date.now()),
            });
            if (streamRes.kind === "unsupported") {
              initialObs = await client.sendMessage({
                messageId: turn.idempotencyKey,
                promptText: turn.promptText,
                contextId: session.remoteSessionId,
                handoffId: session.handoffId,
              });
            } else if (streamRes.kind === "not_found") {
              throw new BridgeError("TARGET_UNAVAILABLE", "A2A streaming endpoint returned task not found.");
            } else {
              initialObs = streamRes;
            }
          } else {
            initialObs = await client.sendMessage({
              messageId: turn.idempotencyKey,
              promptText: turn.promptText,
              contextId: session.remoteSessionId,
              handoffId: session.handoffId,
            });
          }
        } catch (err) {
          if (!(err instanceof BridgeError)) throw err;
          const diagnosis: DeliveryDiagnosis =
            err.code === "AUTH_LOGIN_REQUIRED"
              ? {
                  phase: "in_flight",
                  sent: "no",
                  category: "auth",
                  retrySafe: false,
                  summary: err.message,
                  ...(err.remediation ? { remediation: err.remediation } : {}),
                }
              : err.code === "CONTRACT_VIOLATION"
                ? {
                    phase: "pre_send",
                    sent: "no",
                    category: "contract",
                    retrySafe: false,
                    summary: err.message,
                    ...(err.remediation ? { remediation: err.remediation } : {}),
                  }
                : {
                    phase: "in_flight",
                    sent: "unknown",
                    category: /timed? ?out/i.test(err.message) ? "timeout" : "network",
                    retrySafe: false,
                    summary: err.message,
                    ...(err.remediation ? { remediation: err.remediation } : {}),
                  };
          ctx.store.markTurnUncertain({
            handoffId: session.handoffId,
            turnId: turn.turnId,
            errorText: err.message,
            observed: buildUncertainObserved(ctx, session.handoffId, err.message, diagnosis),
            now: new Date().toISOString(),
          });
          if (err.code === "AUTH_LOGIN_REQUIRED" || err.code === "CONTRACT_VIOLATION") throw err;
          return ctx.buildRunningOrUncertainResult(
            ctx.requireSession(session.handoffId),
            ctx.requireLatestTurn(session.handoffId),
          );
        }

        if (initialObs.kind === "message") {
          ctx.store.recordDispatched({
            handoffId: session.handoffId,
            turnId: turn.turnId,
            remoteSessionKey,
            remoteSessionId: initialObs.contextId ?? session.remoteSessionId,
            remoteSessionUrl,
            runId: `a2a-msg:${initialObs.messageId}`,
            now: new Date().toISOString(),
          });
          return await ctx.finalizeSettledTurn({
            session: ctx.requireSession(session.handoffId),
            turn: ctx.requireLatestTurn(session.handoffId),
            terminalReplyText: initialObs.replyText,
            a2aObserved: initialObs.a2aObserved,
          });
        }

        ctx.store.recordDispatched({
          handoffId: session.handoffId,
          turnId: turn.turnId,
          remoteSessionKey,
          remoteSessionId: initialObs.contextId ?? session.remoteSessionId,
          remoteSessionUrl,
          runId: initialObs.taskId,
          now: new Date().toISOString(),
        });
      }
    }

    let activeSession = ctx.requireSession(session.handoffId);
    const activeTurn = ctx.requireLatestTurn(session.handoffId);
    if (!activeTurn.runId) {
      return ctx.buildRunningOrUncertainResult(activeSession, activeTurn);
    }

    const card = await client.discoverAgentCard();
    let sseSubAllowed =
      target.streaming === "sse" || (target.streaming !== "poll" && card.streaming === true);
    let pendingObs: A2ATurnObservation | { kind: "not_found" } | undefined = initialObs;
    for (;;) {
      let obs: A2ATurnObservation | { kind: "not_found" };
      if (pendingObs) {
        obs = pendingObs;
        pendingObs = undefined;
      } else if (sseSubAllowed) {
        const remainingForSub = Math.max(100, deadline - Date.now());
        const subRes = await client.subscribeToTask({
          taskId: activeTurn.runId,
          contextId: activeSession.remoteSessionId,
          waitBudgetMs: remainingForSub,
        });
        if (subRes.kind === "unsupported") {
          sseSubAllowed = false;
          obs = await client.getTask(activeTurn.runId);
        } else {
          obs = subRes;
        }
      } else {
        obs = await client.getTask(activeTurn.runId);
      }

      if (obs.kind === "not_found") {
        const errorText = `Remote A2A agent has no task record for "${activeTurn.runId}".`;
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
            remediation: "Inspect the remote A2A agent and call bridge_handoff_reconcile if safe.",
          }),
          now: new Date().toISOString(),
        });
        return ctx.buildRunningOrUncertainResult(
          ctx.requireSession(activeSession.handoffId),
          ctx.requireLatestTurn(activeSession.handoffId),
        );
      }

      if (obs.kind === "message") {
        return await ctx.finalizeSettledTurn({
          session: activeSession,
          turn: activeTurn,
          terminalReplyText: obs.replyText,
          a2aObserved: obs.a2aObserved,
        });
      }

      if (obs.contextId && !activeSession.remoteSessionId) {
        ctx.store.bindRemoteSessionId(activeSession.handoffId, obs.contextId, new Date().toISOString());
        activeSession = ctx.requireSession(activeSession.handoffId);
      }

      if (obs.state === "completed") {
        return await ctx.finalizeSettledTurn({
          session: activeSession,
          turn: activeTurn,
          terminalReplyText: obs.replyText,
          a2aObserved: obs.a2aObserved,
        });
      }
      if (obs.state === "input_required") {
        return await ctx.finalizeSettledTurn({
          session: activeSession,
          turn: activeTurn,
          terminalReplyText:
            obs.replyText || "Remote A2A agent requested additional input (TASK_STATE_INPUT_REQUIRED).",
          a2aInputRequired: true,
          a2aObserved: obs.a2aObserved,
        });
      }
      if (obs.state === "failed" || obs.state === "auth_required") {
        const summary = obs.errorMessage ?? "Remote A2A task failed.";
        return await ctx.finalizeSettledTurn({
          session: activeSession,
          turn: activeTurn,
          runFailedError: summary,
          a2aObserved: obs.a2aObserved,
          deliveryDiagnosis: {
            phase: "post_send",
            sent: "yes",
            category: obs.state === "auth_required" ? "auth" : "provider_error",
            retrySafe: false,
            summary,
          },
        });
      }
      if (obs.state === "canceled") {
        ctx.store.markAborted(
          activeSession.handoffId,
          activeTurn.turnId,
          "Remote A2A task was canceled.",
          new Date().toISOString(),
          activeTurn.dispatchState,
        );
        return ctx.buildEnvelopeFromRecords(
          ctx.requireSession(activeSession.handoffId),
          ctx.requireLatestTurn(activeSession.handoffId),
        );
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        return ctx.buildRunningOrUncertainResult(activeSession, activeTurn);
      }
      await delay(Math.min(400, remaining));
    }
  }

  async abortTurn(
    session: SessionRecord,
    turn: TurnRecord,
    target: A2ATargetConfig,
    params: { reason?: string },
    ctx: TransportHostContext,
  ): Promise<HandoffResultEnvelopeV2> {
    if (!session.remoteSessionKey || !turn.runId) {
      throw new BridgeError(
        "RECONCILIATION_UNCERTAIN",
        "Cannot abort without an accepted run ID. Attach to this handoff to reconcile its submission.",
      );
    }
    if (!turn.runId.startsWith("a2a-msg:")) {
      if (!(await this.getClient(target).cancelTask(turn.runId))) {
        throw new BridgeError(
          "RECONCILIATION_UNCERTAIN",
          "Remote A2A agent did not confirm cancellation of this task. Attach to observe its outcome.",
        );
      }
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
    this.clients.clear();
  }
}
