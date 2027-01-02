import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  buildAntigravityObservedMeta,
  captureAntigravityBaseline,
  DEFAULT_ANTIGRAVITY_SENDER_TIMEOUT_MS,
  DEFAULT_ANTIGRAVITY_WAKE_GRACE_MS,
  enqueueAntigravitySidecarDispatch,
  inspectAntigravityExecutorError,
  inspectAntigravityMailbox,
  inspectAntigravitySidecarHealth,
  listAntigravityDesktopSessions,
  observeAntigravityTranscriptTurn,
  parseAntigravityTurnDispatchRecord,
  readAntigravityDesktopSession,
  readAntigravitySidecarResult,
  resolveAntigravityAppDir,
  resolveAntigravitySidecarDataDir,
  resolveAntigravitySidecarId,
  sha256Utf8,
  type AntigravityTurnDispatchRecord,
} from "../antigravity-desktop-session.js";
import { targetFingerprint } from "../target-identity.js";
import {
  BridgeError,
  type AntigravityDesktopTargetConfig,
  type DeliveryDiagnosis,
  type HandoffResultEnvelopeV2,
  type ObservedResult,
  type PreflightResult,
  type SessionRecord,
  type TurnRecord,
} from "../types.js";
import type { TransportAdapter, TransportHostContext } from "./types.js";

function parseConversationIdFromKey(remoteSessionKey?: string): string | undefined {
  if (!remoteSessionKey?.startsWith("antigravity-desktop:")) return undefined;
  const id = remoteSessionKey.slice("antigravity-desktop:".length).trim();
  return id.length > 0 ? id : undefined;
}

export class AntigravityDesktopTransportAdapter
  implements TransportAdapter<AntigravityDesktopTargetConfig>
{
  readonly transport = "antigravity-desktop" as const;
  readonly supportsLocalWorktree = false;

  buildRemoteSessionKey(): string {
    throw new BridgeError(
      "INVALID_INPUT",
      "Antigravity desktop targets require bridge_handoff_start_existing with an explicit existingSession selector.",
    );
  }

  matchesSession(session: SessionRecord, target: AntigravityDesktopTargetConfig): boolean {
    const conversationId = parseConversationIdFromKey(session.remoteSessionKey);
    if (!conversationId) return false;
    const allowlisted = target.allowedConversationIds.some(
      (allowed) => allowed.trim().toLowerCase() === conversationId.toLowerCase(),
    );
    return (
      allowlisted &&
      (!session.targetFingerprint || session.targetFingerprint === targetFingerprint(target))
    );
  }

  async preflight(
    target: AntigravityDesktopTargetConfig,
    params: { targetId: string; repoId?: string; issueQuery?: string },
    ctx: TransportHostContext,
  ): Promise<PreflightResult> {
    const sidecarHealth = inspectAntigravitySidecarHealth(target);
    const sessions = listAntigravityDesktopSessions(target);
    const ready = sessions.filter((s) => s.canSend);
    const liveIdleCount = sessions.filter((s) => s.live && s.liveStatus === "idle").length;

    let remediation: string | undefined;
    if (!sidecarHealth.healthy) {
      remediation = sidecarHealth.remediation ?? sidecarHealth.reason;
    } else if (sessions.length === 0) {
      remediation =
        "No allowlisted Antigravity Desktop conversations were found in conversation_summaries.db. Check allowedConversationIds.";
    } else if (ready.length === 0) {
      remediation =
        `Allowlisted Antigravity conversation(s) found (${sessions.length}), but none are ready to receive: ` +
        sessions
          .map((s) => `${s.title} (${s.liveStatus}): ${s.sendBlockedReason ?? "not ready"}`)
          .join("; ");
    }

    return {
      targetId: params.targetId,
      transport: "antigravity-desktop",
      gatewayHealthy: false,
      targetHealthy: sidecarHealth.healthy && ready.length > 0,
      authReady: sidecarHealth.healthy,
      agentFound: sessions.length > 0,
      availableAgentIds: sessions.map((s) => `${s.title} (${s.conversationId})`),
      antigravityReadiness: {
        sidecarHealthy: sidecarHealth.healthy,
        sidecarId: sidecarHealth.sidecarId,
        sidecarDataDir: sidecarHealth.sidecarDataDir,
        ...(sidecarHealth.pid !== undefined ? { sidecarPid: sidecarHealth.pid } : {}),
        ...(sidecarHealth.ageMs !== undefined ? { heartbeatAgeMs: sidecarHealth.ageMs } : {}),
        ...(sidecarHealth.reason ? { sidecarIssue: sidecarHealth.reason } : {}),
        allowlistedCount: sessions.length,
        liveIdleCount,
        sendReadyCount: ready.length,
        sessions,
      },
      rivalPullRequests: await ctx.githubReconciler.findRivalPullRequests(params),
      ...(remediation ? { remediation } : {}),
    };
  }

  async attachTurn(
    session: SessionRecord,
    turn: TurnRecord,
    target: AntigravityDesktopTargetConfig,
    waitBudgetMs: number,
    ctx: TransportHostContext,
  ): Promise<HandoffResultEnvelopeV2> {
    const { handoffId } = session;
    const { turnId } = turn;
    const appDir = resolveAntigravityAppDir(target);
    const sidecarId = resolveAntigravitySidecarId(target);
    const sidecarDataDir = resolveAntigravitySidecarDataDir(target);
    const senderTimeoutMs = target.senderTimeoutMs ?? DEFAULT_ANTIGRAVITY_SENDER_TIMEOUT_MS;
    const wakeGraceMs = target.wakeGraceMs ?? DEFAULT_ANTIGRAVITY_WAKE_GRACE_MS;
    const overallDeadline = Date.now() + Math.max(0, waitBudgetMs);

    const conversationId =
      session.existingSession?.sessionId ??
      session.remoteSessionId ??
      parseConversationIdFromKey(session.remoteSessionKey);
    if (!conversationId) {
      throw new BridgeError(
        "INVALID_CONTRACT_CONFLICT",
        `Handoff "${handoffId}" is missing its bound Antigravity conversationId.`,
      );
    }

    let record = parseAntigravityTurnDispatchRecord(turn.createParamsJson);

    // Stage 1: Prepare & enqueue at most once when turn is still in 'prepared' state.
    if (turn.dispatchState === "prepared") {
      let baseline;
      let currentSummary;
      try {
        currentSummary = readAntigravityDesktopSession(target, { sessionId: conversationId }).summary;
        baseline = captureAntigravityBaseline(target, conversationId);
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        const diagnosis: DeliveryDiagnosis = {
          phase: "pre_send",
          sent: "no",
          category: /sidecar/i.test(reason) ? "auth" : "provider_busy",
          retrySafe: true,
          summary: reason,
          remediation:
            "Ensure the Antigravity bridge sidecar is running and the target conversation is idle with zero pending undelivered messages.",
        };
        return await ctx.finalizeSettledTurn({
          session,
          turn,
          runFailedError: reason,
          deliveryDiagnosis: diagnosis,
        });
      }

      const dispatchId = record?.dispatchId ?? `ag_${turn.turnId.replace(/[^A-Za-z0-9._-]/g, "_")}_${randomUUID().slice(0, 8)}`;
      const issuedAtMs = Date.now();
      const expiresAtMs = issuedAtMs + Math.max(5_000, senderTimeoutMs);
      record = {
        kind: "antigravity_desktop_turn",
        dispatchId,
        conversationId: currentSummary.conversationId,
        projectId: currentSummary.projectId,
        title: currentSummary.title,
        sidecarId,
        promptSha256: sha256Utf8(turn.promptText),
        baseline,
        queuedAtMs: issuedAtMs,
      };
      ctx.store.updateTurnCreateParams(
        handoffId,
        turnId,
        JSON.stringify(record),
        new Date(issuedAtMs).toISOString(),
      );

      if (!(target.observeForeground ? ctx.claimObservedDispatch?.() : ctx.store.claimDispatch(handoffId, turnId))) {
        return ctx.inspectHandoff({ handoffId, expectedTurnId: turnId });
      }

      try {
        enqueueAntigravitySidecarDispatch({
          sidecarDataDir,
          dispatchId: record.dispatchId,
          conversationId: record.conversationId,
          prompt: turn.promptText,
          promptSha256: record.promptSha256,
          issuedAtMs,
          expiresAtMs,
        });
      } catch (err) {
        ctx.store.releaseUnsentClaim(handoffId, turnId);
        const reason = `Failed to enqueue Antigravity sidecar dispatch: ${err instanceof Error ? err.message : String(err)}`;
        return await ctx.finalizeSettledTurn({
          session,
          turn: ctx.requireLatestTurn(handoffId, turnId),
          runFailedError: reason,
          deliveryDiagnosis: {
            phase: "pre_send",
            sent: "no",
            category: "provider_error",
            retrySafe: true,
            summary: reason,
          },
        });
      }
    }

    if (!record) {
      throw new BridgeError(
        "RECONCILIATION_UNCERTAIN",
        `Turn "${turnId}" of handoff "${handoffId}" is missing its Antigravity dispatch metadata.`,
      );
    }

    // Stage 2: Wait for sidecar dispatch receipt if not yet recorded as dispatched.
    let currentTurn = ctx.requireLatestTurn(handoffId, turnId);
    if (currentTurn.dispatchState !== "dispatched") {
      const sendWaitDeadline = Math.min(
        Math.max(Date.now() + 250, overallDeadline),
        (record.queuedAtMs ?? Date.now()) + senderTimeoutMs,
      );
      let sidecarResult = readAntigravitySidecarResult(sidecarDataDir, record.dispatchId);
      while (!sidecarResult && Date.now() < sendWaitDeadline) {
        await delay(Math.min(120, Math.max(20, sendWaitDeadline - Date.now())));
        sidecarResult = readAntigravitySidecarResult(sidecarDataDir, record.dispatchId);
      }

      if (!sidecarResult) {
        const mailbox = inspectAntigravityMailbox({
          appDir,
          conversationId: record.conversationId,
          sidecarId: record.sidecarId,
          promptSha256: record.promptSha256,
          attemptedAtMs: record.queuedAtMs ?? Date.now() - senderTimeoutMs,
          pinnedMessageId: record.pinnedMessageId,
        });
        const agObs = buildAntigravityObservedMeta({ record, mailbox });
        const reason =
          `Waiting for Antigravity sidecar "${record.sidecarId}" to confirm dispatch "${record.dispatchId}".`;
        const diagnosis: DeliveryDiagnosis = {
          phase: "in_flight",
          sent: mailbox.state === "not_observed" ? "unknown" : "yes",
          category: "provider_busy",
          retrySafe: false,
          summary: reason,
        };
        const pubLedger = ctx.store.getPublicationLedger(handoffId);
        const observed: ObservedResult = {
          reachableRefVerified: false,
          reconciledPrState: pubLedger.prState,
          reconciledPrUrl: pubLedger.prUrl,
          verificationNotes: [reason],
          antigravityDesktop: agObs,
          deliveryDiagnosis: diagnosis,
        };
        ctx.store.updateTurnObservation({
          handoffId,
          turnId,
          observed,
          directive: {
            action: "POLL_ATTACH",
            reason,
            remainingTurnBudget: null,
          },
          errorText: reason,
          now: new Date().toISOString(),
        });
        return ctx.inspectHandoff({ handoffId, expectedTurnId: turnId });
      }

      if (
        sidecarResult.status === "expired_before_send" ||
        sidecarResult.status === "agentapi_unavailable" ||
        sidecarResult.status === "invalid_request"
      ) {
        const reason = sidecarResult.error ?? `Sidecar refused dispatch before send (${sidecarResult.status}).`;
        return await ctx.finalizeSettledTurn({
          session: ctx.requireSession(handoffId),
          turn: ctx.requireLatestTurn(handoffId, turnId),
          runFailedError: reason,
          deliveryDiagnosis: {
            phase: "pre_send",
            sent: "no",
            category: sidecarResult.status === "agentapi_unavailable" ? "auth" : "contract",
            retrySafe: true,
            summary: reason,
          },
        });
      }

      record = {
        ...record,
        attemptedAtMs: sidecarResult.attemptedAtMs,
        returnedAtMs: sidecarResult.returnedAtMs,
      };
      ctx.store.updateTurnCreateParams(
        handoffId,
        turnId,
        JSON.stringify(record),
        new Date().toISOString(),
      );

      if (sidecarResult.status !== "ok") {
        const mailbox = inspectAntigravityMailbox({
          appDir,
          conversationId: record.conversationId,
          sidecarId: record.sidecarId,
          promptSha256: record.promptSha256,
          attemptedAtMs: sidecarResult.attemptedAtMs,
          returnedAtMs: sidecarResult.returnedAtMs,
          pinnedMessageId: record.pinnedMessageId,
        });
        const agObs = buildAntigravityObservedMeta({ record, mailbox });
        const detail =
          sidecarResult.error ??
          sidecarResult.spawnError ??
          sidecarResult.stderr ??
          `agentapi exited with status ${String(sidecarResult.exitCode ?? "unknown")}`;
        const reason = `Antigravity sidecar send-message failed or remained uncertain (${sidecarResult.status}): ${detail}`;
        const sentFlag = mailbox.state !== "not_observed" ? "yes" : "unknown";
        const diagnosis: DeliveryDiagnosis = {
          phase: sentFlag === "yes" ? "post_send" : "in_flight",
          sent: sentFlag,
          category: "provider_error",
          retrySafe: false,
          summary: reason,
          remediation:
            "Inspect the target conversation in Antigravity Desktop App before reconciling or starting a new turn.",
        };
        const pubLedger = ctx.store.getPublicationLedger(handoffId);
        ctx.store.markTurnUncertain({
          handoffId,
          turnId,
          errorText: reason,
          observed: {
            reachableRefVerified: false,
            reconciledPrState: pubLedger.prState,
            reconciledPrUrl: pubLedger.prUrl,
            verificationNotes: [reason],
            antigravityDesktop: agObs,
            deliveryDiagnosis: diagnosis,
          },
          directive: {
            action: "ESCALATE_TO_HUMAN",
            reason,
            remainingTurnBudget: null,
          },
          now: new Date().toISOString(),
        });
        return ctx.inspectHandoff({ handoffId, expectedTurnId: turnId });
      }

      ctx.store.recordDispatched({
        handoffId,
        turnId,
        remoteSessionKey: `antigravity-desktop:${record.conversationId}`,
        remoteSessionId: record.conversationId,
        runId: record.dispatchId,
        now: new Date().toISOString(),
      });
    }

    // Stage 3: Observe mailbox wake + multi-step transcript completion.
    while (true) {
      const mailbox = inspectAntigravityMailbox({
        appDir,
        conversationId: record.conversationId,
        sidecarId: record.sidecarId,
        promptSha256: record.promptSha256,
        attemptedAtMs: record.attemptedAtMs ?? record.queuedAtMs ?? Date.now() - 60_000,
        returnedAtMs: record.returnedAtMs,
        pinnedMessageId: record.pinnedMessageId,
      });

      if (mailbox.messageId && mailbox.messageId !== record.pinnedMessageId) {
        record = {
          ...record,
          pinnedMessageId: mailbox.messageId,
          ...(mailbox.messageTimestamp ? { pinnedMessageTimestamp: mailbox.messageTimestamp } : {}),
        };
        ctx.store.updateTurnCreateParams(
          handoffId,
          turnId,
          JSON.stringify(record),
          new Date().toISOString(),
        );
      }

      let liveSummary;
      try {
        liveSummary = readAntigravityDesktopSession(target, {
          sessionId: record.conversationId,
        }).summary;
      } catch {
        liveSummary = undefined;
      }

      const conversationIdle = liveSummary ? liveSummary.liveStatus === "idle" : false;
      const summaryStepCount = liveSummary ? liveSummary.stepCount : record.baseline.nextStepIndex;

      const transcriptObs = observeAntigravityTranscriptTurn({
        baseline: record.baseline,
        promptSha256: record.promptSha256,
        conversationIdle,
        summaryStepCount,
      });

      if (transcriptObs.status === "completed") {
        const agObs = buildAntigravityObservedMeta({
          record,
          mailbox: mailbox.state === "not_observed" ? { ...mailbox, state: "read" } : mailbox,
          transcriptObs,
        });
        return await ctx.finalizeSettledTurn({
          session: ctx.requireSession(handoffId),
          turn: ctx.requireLatestTurn(handoffId, turnId),
          terminalReplyText: transcriptObs.replyText,
          antigravityDesktopObserved: agObs,
        });
      }

      if (transcriptObs.status === "awaiting_turn_start") {
        const executorError = inspectAntigravityExecutorError({
          appDir,
          conversationId: record.conversationId,
          minStepIndex: record.baseline.nextStepIndex,
        });
        if (executorError) {
          const agObs = buildAntigravityObservedMeta({
            record,
            mailbox,
            transcriptObs,
            executorError,
          });
          const reason =
            `${executorError.summary} Message${mailbox.messageId ? ` (${mailbox.messageId})` : ""} was delivered to mailbox (${mailbox.state}), ` +
            "but the conversation could not start its turn.";
          const diagnosis: DeliveryDiagnosis = {
            phase: "post_send",
            sent: "yes",
            category: "provider_error",
            retrySafe: false,
            summary: reason,
            remediation:
              "Select an available model in that Antigravity Desktop conversation, send one short message in the tab to clear the stalled state, then call bridge_handoff_attach or bridge_handoff_reconcile.",
          };
          const pubLedger = ctx.store.getPublicationLedger(handoffId);
          ctx.store.markTurnUncertain({
            handoffId,
            turnId,
            errorText: reason,
            observed: {
              reachableRefVerified: false,
              reconciledPrState: pubLedger.prState,
              reconciledPrUrl: pubLedger.prUrl,
              verificationNotes: [reason],
              antigravityDesktop: agObs,
              deliveryDiagnosis: diagnosis,
            },
            directive: {
              action: "ESCALATE_TO_HUMAN",
              reason,
              remainingTurnBudget: null,
            },
            now: new Date().toISOString(),
          });
          return ctx.inspectHandoff({ handoffId, expectedTurnId: turnId });
        }

        const sentAnchorMs = record.returnedAtMs ?? record.attemptedAtMs ?? Date.now();
        const elapsedSinceSendMs = Date.now() - sentAnchorMs;
        if (
          conversationIdle &&
          mailbox.state === "pending_undelivered" &&
          elapsedSinceSendMs >= wakeGraceMs
        ) {
          const agObs = buildAntigravityObservedMeta({ record, mailbox, transcriptObs });
          const reason =
            `Message ${mailbox.messageId ?? "(pending)"} is present in the Antigravity mailbox, ` +
            `but the idle conversation "${record.title}" did not wake within ${elapsedSinceSendMs} ms (undelivered marker still present).`;
          const diagnosis: DeliveryDiagnosis = {
            phase: "post_send",
            sent: "yes",
            category: "provider_busy",
            retrySafe: false,
            summary: reason,
            remediation:
              "Do NOT resend duplicate prompts. Open the conversation tab in Antigravity Desktop App, send one short wake message if needed, and call bridge_handoff_attach to collect the reply.",
          };
          const pubLedger = ctx.store.getPublicationLedger(handoffId);
          ctx.store.markTurnUncertain({
            handoffId,
            turnId,
            errorText: reason,
            observed: {
              reachableRefVerified: false,
              reconciledPrState: pubLedger.prState,
              reconciledPrUrl: pubLedger.prUrl,
              verificationNotes: [reason],
              antigravityDesktop: agObs,
              deliveryDiagnosis: diagnosis,
            },
            directive: {
              action: "ESCALATE_TO_HUMAN",
              reason,
              remainingTurnBudget: null,
            },
            now: new Date().toISOString(),
          });
          return ctx.inspectHandoff({ handoffId, expectedTurnId: turnId });
        }
      }

      if (Date.now() >= overallDeadline) {
        const agObs = buildAntigravityObservedMeta({ record, mailbox, transcriptObs });
        const reason =
          transcriptObs.status === "in_progress"
            ? `Antigravity Desktop conversation "${record.title}" is actively executing turn (steps ${transcriptObs.startStepIndex}..${transcriptObs.currentStepIndex}, toolsUsed=${transcriptObs.toolsUsedCount}).`
            : `Message dispatched to Antigravity Desktop conversation "${record.title}" (mailbox=${mailbox.state}); awaiting turn completion.`;
        const diagnosis: DeliveryDiagnosis = {
          phase: "post_send",
          sent: "yes",
          category: "provider_busy",
          retrySafe: false,
          summary: reason,
        };
        const pubLedger = ctx.store.getPublicationLedger(handoffId);
        ctx.store.updateTurnObservation({
          handoffId,
          turnId,
          observed: {
            reachableRefVerified: false,
            reconciledPrState: pubLedger.prState,
            reconciledPrUrl: pubLedger.prUrl,
            verificationNotes: [reason],
            antigravityDesktop: agObs,
            deliveryDiagnosis: diagnosis,
          },
          directive: {
            action: "POLL_ATTACH",
            reason,
            remainingTurnBudget: null,
          },
          now: new Date().toISOString(),
        });
        return ctx.inspectHandoff({ handoffId, expectedTurnId: turnId });
      }

      await delay(Math.min(200, Math.max(25, overallDeadline - Date.now())));
    }
  }

  async abortTurn(): Promise<HandoffResultEnvelopeV2> {
    throw new BridgeError(
      "INVALID_CONTRACT_CONFLICT",
      "An existing Antigravity Desktop session cannot be force-cancelled safely by the bridge. Pass localOnly=true to close local tracking without affecting the live chat.",
    );
  }

  async close(): Promise<void> {
    // Antigravity Desktop targets use local SQLite + sidecar spool files with no persistent sockets.
  }
}
