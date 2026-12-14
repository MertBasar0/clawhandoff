import { buildPrettySessionUrl, OpenClawGatewayClient } from "../gateway-client.js";
import {
  BridgeError,
  type GatewayTargetConfig,
  type HandoffResultEnvelopeV2,
  type PreflightResult,
  type SessionRecord,
  type TurnRecord,
} from "../types.js";
import type { TransportAdapter, TransportHostContext } from "./types.js";

const NON_GATEWAY_KEY_PREFIXES = ["desktop:", "browser:", "a2a:", "codex:", "acp:", "acpx:"];

export class GatewayTransportAdapter implements TransportAdapter<GatewayTargetConfig> {
  readonly transport = "gateway" as const;
  readonly supportsLocalWorktree = false;

  buildRemoteSessionKey(target: GatewayTargetConfig, handoffId: string): string {
    return `agent:${target.agentId}:bridge-${handoffId.slice(5)}`;
  }

  matchesSession(session: SessionRecord): boolean {
    const key = session.remoteSessionKey;
    if (!key) return false;
    return !NON_GATEWAY_KEY_PREFIXES.some((prefix) => key.startsWith(prefix));
  }

  async preflight(
    target: GatewayTargetConfig,
    params: { targetId: string; repoId?: string; issueQuery?: string },
    ctx: TransportHostContext,
  ): Promise<PreflightResult> {
    const client = new OpenClawGatewayClient(target, ctx.config.dataDir);
    let gatewayHealthy = false;
    let authReady = false;
    let agentFound = false;
    let defaultAgentId: string | undefined;
    let availableAgentIds: string[] = [];
    let remediation: string | undefined;

    try {
      const h = await client.health();
      gatewayHealthy = h.ok;
      authReady = h.ok;
      if (gatewayHealthy) {
        const roster = await client.listAgents();
        defaultAgentId = roster.defaultId;
        availableAgentIds = roster.agentIds;
        agentFound =
          roster.agentIds.length === 0 || roster.agentIds.includes(target.agentId);
        if (!agentFound) {
          remediation = `Configured agentId "${target.agentId}" not found on target "${params.targetId}". Available agents: ${roster.agentIds.join(", ")}.`;
        }
      }
    } catch (err) {
      if (err instanceof BridgeError && err.code === "AUTH_LOGIN_REQUIRED") {
        gatewayHealthy = false;
        authReady = false;
        remediation = err.remediation ?? err.message;
      } else {
        throw err;
      }
    }

    const rivalPullRequests = await ctx.githubReconciler.findRivalPullRequests({
      repoId: params.repoId,
      issueQuery: params.issueQuery,
    });

    return {
      targetId: params.targetId,
      transport: "gateway",
      gatewayHealthy,
      targetHealthy: gatewayHealthy,
      authReady,
      agentFound,
      defaultAgentId,
      availableAgentIds,
      rivalPullRequests,
      ...(remediation ? { remediation } : {}),
    };
  }

  async attachTurn(
    session: SessionRecord,
    latestTurn: TurnRecord,
    target: GatewayTargetConfig,
    waitBudgetMs: number,
    ctx: TransportHostContext,
  ): Promise<HandoffResultEnvelopeV2> {
    const client = new OpenClawGatewayClient(target, ctx.config.dataDir);
    const deadline = Date.now() + waitBudgetMs;

    // Only a prepared intent may be sent; reconcile uncertain submissions by reading.
    let activeSession = ctx.requireSession(session.handoffId);
    let activeTurn = ctx.requireLatestTurn(session.handoffId);

    if (!activeTurn.runId) {
      await this.reconcileUndispatchedTurn(activeSession, activeTurn, target, client, ctx);
      activeSession = ctx.requireSession(session.handoffId);
      activeTurn = ctx.requireLatestTurn(session.handoffId);
    }

    if (
      activeTurn.dispatchState === "settled" ||
      activeTurn.dispatchState === "failed" ||
      activeTurn.dispatchState === "aborted"
    ) {
      return ctx.buildEnvelopeFromRecords(activeSession, activeTurn);
    }

    if (!activeTurn.runId || !activeSession.remoteSessionKey) {
      return ctx.buildRunningOrUncertainResult(activeSession, activeTurn);
    }

    // Phase 2: Bounded wait slices (`cancel_wait` returns running without aborting remote job).
    let terminalReplyText: string | undefined;
    let runFailedError: string | undefined;
    let runSettled = false;
    let waitRecordMissing = false;

    // Always perform at least one quick observation probe (even when waitBudgetMs === 0).
    do {
      const remaining = deadline - Date.now();
      const sliceMs = waitBudgetMs === 0 ? 150 : Math.max(150, Math.min(25_000, remaining));
      const obs = await client.waitRunSlice(activeTurn.runId, sliceMs);
      if (obs.state === "not_found") {
        waitRecordMissing = true;
        break;
      }
      if (obs.state === "completed") {
        runSettled = true;
        terminalReplyText = obs.terminalReplyText;
        break;
      }
      if (obs.state === "failed") {
        runSettled = true;
        runFailedError = obs.errorMessage ?? "Remote run failed.";
        break;
      }
    } while (Date.now() < deadline);

    // A terminal agent.wait snapshot expires on the Gateway. At most once per attach,
    // consult its durable projection and bind the answer to this physical session and run.
    if (
      !runFailedError &&
      !terminalReplyText &&
      activeSession.remoteSessionId &&
      (latestTurn.runId || runSettled || waitRecordMissing)
    ) {
      const history = await client.readHistory(activeSession.remoteSessionKey, activeSession.remoteSessionId);
      if (history.sessionKey === activeSession.remoteSessionKey && history.sessionId === activeSession.remoteSessionId) {
        if (!runSettled && history.lastTerminalRun?.id === activeTurn.runId) {
          runSettled = true;
          if (history.lastTerminalRun.status !== "done") {
            runFailedError = `Remote run ended with status ${history.lastTerminalRun.status}.`;
          }
        }
        if (runSettled && !runFailedError) {
          terminalReplyText = [...history.messages]
            .reverse()
            .find((m) => m.finalAnswer && m.runId === activeTurn.runId && m.text.trim())?.text;
        }
      }
    }
    if (!runSettled) {
      if (waitRecordMissing) {
        ctx.store.markTurnUncertain({
          handoffId: activeSession.handoffId,
          turnId: activeTurn.turnId,
          errorText:
            "Gateway no longer has this run's wait record or exact terminal history. Inspect the bound session before continuing.",
          now: new Date().toISOString(),
        });
        return ctx.buildRunningOrUncertainResult(
          ctx.requireSession(activeSession.handoffId),
          ctx.requireLatestTurn(activeSession.handoffId),
        );
      }
      return ctx.buildRunningOrUncertainResult(activeSession, activeTurn);
    }

    // Phase 3: Run settled — correlate exact turn reply from chat.history + verify Git & PR state.
    return await ctx.finalizeSettledTurn({
      session: activeSession,
      turn: activeTurn,
      terminalReplyText,
      runFailedError,
    });
  }

  async abortTurn(
    session: SessionRecord,
    turn: TurnRecord,
    target: GatewayTargetConfig,
    _params: { reason?: string },
    ctx: TransportHostContext,
  ): Promise<HandoffResultEnvelopeV2> {
    if (!session.remoteSessionKey || !turn.runId) {
      throw new BridgeError(
        "RECONCILIATION_UNCERTAIN",
        "Cannot abort without an accepted run ID. Attach to this handoff to reconcile its submission.",
      );
    }
    const client = new OpenClawGatewayClient(target, ctx.config.dataDir);
    if (!(await client.abortRun(session.remoteSessionKey, turn.runId))) {
      throw new BridgeError(
        "RECONCILIATION_UNCERTAIN",
        "Gateway did not confirm cancellation of this run. Attach to observe its outcome.",
      );
    }
    ctx.store.markAborted(
      session.handoffId,
      turn.turnId,
      _params.reason ?? "Aborted by local orchestrator.",
      new Date().toISOString(),
    );
    return ctx.buildEnvelopeFromRecords(
      ctx.requireSession(session.handoffId),
      ctx.requireLatestTurn(session.handoffId),
    );
  }

  async close(): Promise<void> {
    // Gateway clients are created per request.
  }

  private async reconcileUndispatchedTurn(
    session: SessionRecord,
    turn: TurnRecord,
    target: GatewayTargetConfig,
    client: OpenClawGatewayClient,
    ctx: TransportHostContext,
  ): Promise<void> {
    const { handoffId, remoteSessionKey } = session;
    const { turnId } = turn;
    const recordUncertain = (errorText: string) =>
      ctx.store.markTurnUncertain({ handoffId, turnId, errorText, now: new Date().toISOString() });
    const recordAccepted = (runId: string, key: string, sessionId?: string) =>
      ctx.store.recordDispatched({
        handoffId,
        turnId,
        runId,
        remoteSessionKey: key,
        remoteSessionId: sessionId,
        remoteSessionUrl: buildPrettySessionUrl({
          originUrl: target.url,
          agentId: target.agentId,
          label: session.title,
          sessionKey: key,
        }),
        now: new Date().toISOString(),
      });

    // Older 'dispatch_pending' rows predate the pre-I/O claim and may have reached the Gateway.
    if (turn.dispatchState !== "prepared") {
      if (!remoteSessionKey) {
        recordUncertain(
          "The original submission has no recorded session key. Inspect the Gateway before starting another handoff.",
        );
        return;
      }
      const expectedRunId = turn.kind === "initial" ? undefined : turn.idempotencyKey;
      let history;
      try {
        history = await client.readHistory(remoteSessionKey, session.remoteSessionId, expectedRunId);
      } catch (err) {
        if (!(err instanceof BridgeError) || err.code === "AUTH_LOGIN_REQUIRED") throw err;
        recordUncertain(`Cannot confirm submission in Gateway history: ${err.message}`);
        return;
      }
      // Initial runs use a Gateway-generated UUID; followups use the chat.send idempotency key.
      // Only the exact stored user submission or an input receipt proves which run was accepted.
      const matching = history.messages.filter(
        (m) =>
          m.role === "user" &&
          m.text === turn.promptText &&
          m.runId &&
          (!expectedRunId || m.runId === expectedRunId),
      );
      const runId = history.acceptedRunId ?? (matching.length === 1 ? matching[0]?.runId : undefined);
      if (
        history.sessionKey !== remoteSessionKey ||
        !history.sessionId ||
        (session.remoteSessionId && session.remoteSessionId !== history.sessionId) ||
        !runId
      ) {
        recordUncertain(
          "No exact acceptance record for this turn in the bound Gateway session. Inspect the session or attach again when its receipt becomes visible.",
        );
        return;
      }
      recordAccepted(runId, remoteSessionKey, history.sessionId);
      return;
    }

    // Fail authentication read-only, while the never-submitted intent is still safe to resume.
    await client.health();
    const initialParams =
      turn.kind === "initial" && turn.createParamsJson
        ? (JSON.parse(turn.createParamsJson) as Parameters<OpenClawGatewayClient["createSession"]>[0])
        : undefined;
    if (!remoteSessionKey || (turn.kind === "initial" && initialParams?.key !== remoteSessionKey)) {
      throw new BridgeError("INVALID_INPUT", "Prepared turn has no matching target session key.");
    }
    if (!ctx.store.claimDispatch(handoffId, turnId)) return;
    let result;
    try {
      result = initialParams
        ? await client.createSession(initialParams)
        : await client.sendChat({
            sessionKey: remoteSessionKey,
            sessionId: session.remoteSessionId,
            agentId: target.agentId,
            message: turn.promptText,
            idempotencyKey: turn.idempotencyKey,
          });
    } catch (err) {
      if (!(err instanceof BridgeError)) throw err;
      recordUncertain(err.message);
      if (err.code === "AUTH_LOGIN_REQUIRED") throw err;
      return;
    }
    if ("key" in result && result.key !== remoteSessionKey) {
      recordUncertain("Gateway returned a different session key than the prepared handoff. Inspect the original submission.");
      return;
    }
    if ("runError" in result && result.runError && !result.runId) {
      const error = `Gateway rejected the opening turn: ${JSON.stringify(result.runError)}`;
      ctx.store.settleTurn({
        handoffId,
        turnId,
        lifecycleStatus: "failed",
        dispatchState: "failed",
        observed: { reachableRefVerified: false, reconciledPrState: "none", verificationNotes: [error] },
        directive: { action: "ESCALATE_TO_HUMAN", reason: error, remainingTurnBudget: null },
        sameBlockerStreak: 0,
        errorText: error,
        now: new Date().toISOString(),
      });
      return;
    }
    if (result.runId) {
      recordAccepted(
        result.runId,
        remoteSessionKey,
        "sessionId" in result ? result.sessionId : session.remoteSessionId,
      );
    } else {
      recordUncertain("Gateway returned a session without a run ID. Attach to look for this exact submission.");
    }
  }
}
