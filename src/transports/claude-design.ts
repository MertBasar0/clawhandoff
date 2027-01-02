import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { discoverMetadataFiles, locateTranscriptFile } from "../claude-design-paths.js";
import {
  buildLocalPreSendRefusalObservation,
  listClaudeDesktopSessions,
  sendClaudeDesignTask,
  type ClaudeDesignObservationResult,
  type ClaudeDesignSendRequest,
} from "../claude-design-session.js";
import type {
  ClaudeDeliveryDiagnosis,
  ClaudeDesignObservedResult,
  ClaudeDesktopTargetConfig,
} from "../claude-design-types.js";
import { targetFingerprint } from "../target-identity.js";
import { ClaudeDesignArtifactVerifier } from "../verifiers/index.js";
import {
  BridgeError,
  type DeliveryDiagnosis,
  type HandoffResultEnvelopeV2,
  type ObservedResult,
  type OrchestratorAction,
  type PreflightResult,
  type SessionRecord,
  type TurnRecord,
} from "../types.js";
import type { TransportAdapter, TransportHostContext } from "./types.js";

function projectClaudeDeliveryDiagnosis(
  diag: ClaudeDeliveryDiagnosis,
  observed?: ClaudeDesignObservedResult,
): DeliveryDiagnosis | undefined {
  if (diag.category === "completed") return undefined;
  const pendingApprovalTool =
    observed?.milestones.designCanvas?.pendingApprovalToolName ??
    observed?.pendingToolApproval?.toolName;
  if (diag.category === "receiver_turn_in_progress" && pendingApprovalTool) {
    return {
      phase: "post_send",
      sent: "yes",
      category: "permission",
      retrySafe: false,
      summary: diag.summary,
      ...(diag.operatorAction ? { remediation: diag.operatorAction } : {}),
    };
  }
  const confirmedUnsent = diag.deliveryOutcome.status === "confirmed_unsent";
  const visible = diag.deliveryOutcome.status === "visible_in_receiver";
  let phase: DeliveryDiagnosis["phase"] = "in_flight";
  let sent: DeliveryDiagnosis["sent"] = "unknown";
  let category: DeliveryDiagnosis["category"] = "provider_error";
  let retrySafe = false;

  switch (diag.category) {
    case "local_pre_send_refusal":
      phase = "pre_send";
      sent = "no";
      category = "contract";
      retrySafe = true;
      break;
    case "observed_permission_refuse":
    case "observed_permission_hold":
    case "observed_permission_mismatch":
      phase = confirmedUnsent ? "pre_send" : "post_send";
      sent = confirmedUnsent ? "no" : "yes";
      category = "permission";
      retrySafe = confirmedUnsent;
      break;
    case "provider_explicit_rejection":
      phase = confirmedUnsent ? "pre_send" : "in_flight";
      sent = confirmedUnsent ? "no" : "unknown";
      category = "provider_error";
      retrySafe = false;
      break;
    case "sender_transport_error":
      phase = "in_flight";
      sent = "unknown";
      category = "network";
      retrySafe = false;
      break;
    case "provider_reported_timeout":
      phase = "in_flight";
      sent = "unknown";
      category = "timeout";
      retrySafe = false;
      break;
    case "awaiting_receiver_delivery":
    case "receiver_turn_in_progress":
      phase = visible ? "post_send" : "in_flight";
      sent = "yes";
      category = "provider_busy";
      retrySafe = false;
      break;
    case "delivery_outcome_unknown":
      phase = "in_flight";
      sent = "unknown";
      category = "provider_error";
      retrySafe = false;
      break;
  }

  return {
    phase,
    sent,
    category,
    retrySafe,
    summary: diag.summary,
    ...(diag.operatorAction ? { remediation: diag.operatorAction } : {}),
  };
}

export class ClaudeDesktopTransportAdapter implements TransportAdapter<ClaudeDesktopTargetConfig> {
  readonly transport = "desktop" as const;
  readonly supportsLocalWorktree = false;
  private readonly verifier = new ClaudeDesignArtifactVerifier();

  buildRemoteSessionKey(): string {
    throw new BridgeError("INVALID_INPUT", "Desktop targets require an explicit existing session binding.");
  }

  matchesSession(session: SessionRecord, target: ClaudeDesktopTargetConfig): boolean {
    const key = session.remoteSessionKey;
    return Boolean(
      key &&
        key.startsWith("desktop:claude:") &&
        (!session.targetFingerprint || session.targetFingerprint === targetFingerprint(target)),
    );
  }

  async preflight(
    target: ClaudeDesktopTargetConfig,
    params: { targetId: string; repoId?: string; issueQuery?: string },
    ctx: TransportHostContext,
  ): Promise<PreflightResult> {
    const sessions = listClaudeDesktopSessions(target);
    const ready = sessions.filter((s) => s.canSend);
    const readinessSessions = sessions.map((s) => ({
      sessionId: s.sessionId,
      title: s.title,
      live: s.live,
      liveStatus: s.liveStatus,
      permissionMode: s.permissionMode,
      inboundPolicy: s.inboundPolicy,
      canSend: s.canSend,
      zeroTouchDesignCanvasReady:
        s.canSend &&
        s.permissionMode === "bypassPermissions" &&
        s.inboundPolicy !== "hold" &&
        s.inboundPolicy !== "refuse",
      ...(s.sendBlockedReason ? { sendBlockedReason: s.sendBlockedReason } : {}),
    }));
    const liveIdleCount = readinessSessions.filter((s) => s.live && s.liveStatus === "idle").length;
    const zeroTouchCount = readinessSessions.filter((s) => s.zeroTouchDesignCanvasReady).length;

    let remediation: string | undefined;
    if (sessions.length === 0) {
      remediation = "No allowlisted Claude Desktop Code sessions were found in sessionDirectory.";
    } else if (ready.length === 0) {
      const dormantHint = readinessSessions.some((s) => !s.live)
        ? " If a tab is offline/dormant, open it in Claude Desktop and send one wake-up turn so it registers as a live idle peer."
        : "";
      remediation =
        `Allowlisted sessions found (${sessions.length}), but none are ready to send: ` +
        `${readinessSessions.map((s) => `${s.title} (${s.liveStatus}, permissionMode=${s.permissionMode}): ${s.sendBlockedReason ?? "not ready"}`).join("; ")}.${dormantHint}`;
    } else if (zeroTouchCount === 0) {
      remediation =
        `Send-ready Claude Desktop session(s) found (${ready.length}), but none are zero-touch Design Canvas ready (bypassPermissions + non-held inbound policy): ` +
        `${readinessSessions.filter((s) => s.canSend).map((s) => `${s.title} (permissionMode=${s.permissionMode}, inboundPolicy=${s.inboundPolicy})`).join("; ")}. ` +
        `Switch the dedicated Design Worker tab's permission selector in Claude Desktop to "Bypass permissions" (and ensure inbound peer messages are not held) to run Design Canvas handoffs without interactive approval prompts.`;
    }

    return {
      targetId: params.targetId,
      transport: "desktop",
      gatewayHealthy: false,
      targetHealthy: ready.length > 0,
      authReady: ready.length > 0,
      agentFound: sessions.length > 0,
      availableAgentIds: sessions.map((s) => `${s.title} (${s.sessionId})`),
      desktopReadiness: {
        allowlistedCount: sessions.length,
        liveIdleCount,
        sendReadyCount: ready.length,
        zeroTouchDesignCanvasReadyCount: zeroTouchCount,
        sessions: readinessSessions,
      },
      rivalPullRequests: await ctx.githubReconciler.findRivalPullRequests(params),
      ...(remediation ? { remediation } : {}),
    };
  }

  async attachTurn(
    session: SessionRecord,
    turn: TurnRecord,
    target: ClaudeDesktopTargetConfig,
    waitBudgetMs: number,
    ctx: TransportHostContext,
  ): Promise<HandoffResultEnvelopeV2> {
    const { handoffId } = session;
    const { turnId } = turn;
    const contract = session.envelope.claudeDesign;
    if (!contract || contract.kind !== "claude_design") {
      throw new BridgeError(
        "INVALID_CONTRACT_CONFLICT",
        `Handoff "${handoffId}" is missing its pinned Claude design contract.`,
      );
    }

    const createParams = turn.createParamsJson
      ? (JSON.parse(turn.createParamsJson) as {
          metadataFile?: string;
          transcriptFile?: string;
          selectedRevision?: string;
        })
      : {};
    const metadataFile =
      createParams.metadataFile ??
      discoverMetadataFiles(target.sessionDirectory).get(contract.desktopSessionId);
    const transcriptFile =
      createParams.transcriptFile ??
      locateTranscriptFile(target.transcriptDirectories, contract.cliSessionId);
    if (!metadataFile || !transcriptFile) {
      throw new BridgeError(
        "TARGET_UNAVAILABLE",
        `Cannot locate metadata or transcript files for Claude session "${contract.desktopSessionId}" (${contract.cliSessionId}).`,
      );
    }

    const controlDirectory =
      target.controlDirectory ?? join(ctx.config.dataDir, "claude-design", target.targetId);

    const req: ClaudeDesignSendRequest = {
      ...(contract.contractVersion === 2 ? { contractVersion: 2 as const } : {}),
      requestId: session.requestId,
      handoffId,
      turnId,
      turnNumber: turn.turnNumber,
      desktopSessionId: contract.desktopSessionId,
      cliSessionId: contract.cliSessionId,
      title: contract.chatTitle,
      expectedCwd: contract.expectedCwd,
      parentSessionId: contract.parentSessionId,
      rootSessionId: contract.rootSessionId,
      promptText: turn.promptText,
      workspaceRoot: contract.workspaceRoot,
      files: contract.files,
      ...(contract.outputFiles ? { outputFiles: contract.outputFiles } : {}),
      ...(contract.outputDirectories ? { outputDirectories: contract.outputDirectories } : {}),
      ...(contract.designCanvas ? { designCanvas: contract.designCanvas } : {}),
      controlDirectory,
      metadataFile,
      transcriptFile,
    };

    const recordDispatchIfNeeded = (observation: ClaudeDesignObservationResult) => {
      const { providerMessageId } = observation;
      if (!providerMessageId) return;
      const currentTurn = ctx.requireLatestTurn(handoffId);
      const runId = `claude-design:${providerMessageId}`;
      // A receipt alone cannot clear uncertainty. Require a clean observation
      // of the same peer message before recovering an already recorded run.
      const recovered = currentTurn.dispatchState === "uncertain" &&
        currentTurn.runId === runId && observation.state === "pending" &&
        observation.observed.milestones.requestVisibleInReceiver.observed;
      if (!currentTurn.runId || recovered) {
        ctx.store.recordDispatched({
          handoffId,
          turnId,
          remoteSessionKey: session.remoteSessionKey ?? `desktop:claude:${contract.desktopSessionId}`,
          remoteSessionId: contract.cliSessionId,
          runId,
          now: new Date().toISOString(),
        });
      }
    };

    let obs: ClaudeDesignObservationResult | undefined;
    if (turn.dispatchState === "prepared") {
      let claimed = false;
      try {
        obs = await sendClaudeDesignTask(
          target,
          req,
          async () => {
            if (!(target.observeForeground ? ctx.claimObservedDispatch?.() : ctx.store.claimDispatch(handoffId, turnId))) {
              throw new BridgeError("BUSY_ACTIVE_TURN", "Another coordinator owns this Claude design dispatch.");
            }
            claimed = true;
          },
          { configPath: ctx.config.configFilePath },
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (!claimed && ctx.requireLatestTurn(handoffId).dispatchState === "prepared") {
          const refusal = buildLocalPreSendRefusalObservation({
            handoffId,
            requestId: session.requestId,
            turnId,
            turnNumber: turn.turnNumber,
            target: {
              desktopSessionId: contract.desktopSessionId,
              cliSessionId: contract.cliSessionId,
              title: contract.chatTitle,
              cwd: contract.expectedCwd,
              parentId: contract.parentSessionId,
              rootId: contract.rootSessionId,
            },
            files: contract.files,
            reason: message,
            configPath: ctx.config.configFilePath,
          });
          const deliveryDiagnosis = projectClaudeDeliveryDiagnosis(refusal.diagnosis, refusal);
          ctx.store.settleTurn({
            handoffId,
            turnId,
            lifecycleStatus: "failed",
            dispatchState: "failed",
            observed: {
              reachableRefVerified: false,
              reconciledPrState: "none",
              verificationNotes: [message],
              claudeDesign: refusal,
              ...(deliveryDiagnosis ? { deliveryDiagnosis } : {}),
            },
            directive: {
              action: "ESCALATE_TO_HUMAN",
              reason: message,
              remainingTurnBudget: null,
            },
            sameBlockerStreak: 0,
            errorText: message,
            allowPrepared: true,
            now: new Date().toISOString(),
          });
          return ctx.buildEnvelopeFromRecords(
            ctx.requireSession(handoffId),
            ctx.requireLatestTurn(handoffId),
          );
        }
        obs = await this.verifier.verify({
          target,
          request: req,
          observerWaitExpired: false,
          configPath: ctx.config.configFilePath,
        });
      }
    }

    const deadline = Date.now() + waitBudgetMs;
    for (;;) {
      // Process the last poll through the same state machine as every other
      // observation, including a terminal reply arriving at the deadline.
      const expired = !obs && Date.now() >= deadline;
      obs ??= await this.verifier.verify({
        target,
        request: req,
        observerWaitExpired: expired,
        configPath: ctx.config.configFilePath,
      });
      recordDispatchIfNeeded(obs);

      if (obs.state === "completed") {
        const profile = contract.profile ?? "design";
        const designStarted = obs.observed.milestones.designStarted.observed;
        const action: OrchestratorAction =
          profile === "general" || designStarted ? "COMPLETE" : "ESCALATE_TO_HUMAN";
        const reason =
          profile === "general" || designStarted
            ? obs.reason
            : `${obs.reason} Design start is not evidenced (missing concrete design decision or first output).`;
        ctx.store.settleTurn({
          handoffId,
          turnId,
          lifecycleStatus: "settled",
          dispatchState: "settled",
          rawReplyText: obs.answer,
          observed: {
            reachableRefVerified: false,
            reconciledPrState: "none",
            verificationNotes: [reason],
            claudeDesign: obs.observed,
          },
          directive: {
            action,
            reason,
            remainingTurnBudget: null,
          },
          sameBlockerStreak: 0,
          now: new Date().toISOString(),
        });
        return ctx.buildEnvelopeFromRecords(
          ctx.requireSession(handoffId),
          ctx.requireLatestTurn(handoffId),
        );
      }

      if (obs.state === "refused" || obs.state === "failed") {
        const deliveryDiagnosis = projectClaudeDeliveryDiagnosis(obs.observed.diagnosis, obs.observed);
        ctx.store.settleTurn({
          handoffId,
          turnId,
          lifecycleStatus: "failed",
          dispatchState: "failed",
          observed: {
            reachableRefVerified: false,
            reconciledPrState: "none",
            verificationNotes: [obs.reason],
            claudeDesign: obs.observed,
            ...(deliveryDiagnosis ? { deliveryDiagnosis } : {}),
          },
          directive: {
            action: "ESCALATE_TO_HUMAN",
            reason: obs.reason,
            remainingTurnBudget: null,
          },
          sameBlockerStreak: 0,
          errorText: obs.reason,
          allowPrepared: true,
          now: new Date().toISOString(),
        });
        return ctx.buildEnvelopeFromRecords(
          ctx.requireSession(handoffId),
          ctx.requireLatestTurn(handoffId),
        );
      }

      if (obs.state === "uncertain") {
        const deliveryDiagnosis = projectClaudeDeliveryDiagnosis(obs.observed.diagnosis, obs.observed);
        const observedPayload: ObservedResult = {
          reachableRefVerified: false,
          reconciledPrState: "none",
          verificationNotes: [obs.reason],
          claudeDesign: obs.observed,
          ...(deliveryDiagnosis ? { deliveryDiagnosis } : {}),
        };
        const directive = {
          action: "POLL_ATTACH" as const,
          reason: obs.reason,
          remainingTurnBudget: null,
        };
        ctx.store.markTurnUncertain({
          handoffId,
          turnId,
          errorText: obs.reason,
          observed: observedPayload,
          directive,
          now: new Date().toISOString(),
        });
        return ctx.inspectHandoff({ handoffId, expectedTurnId: turnId });
      }

      if (expired) {
        const deliveryDiagnosis = projectClaudeDeliveryDiagnosis(obs.observed.diagnosis, obs.observed);
        const observedPayload: ObservedResult = {
          reachableRefVerified: false,
          reconciledPrState: "none",
          verificationNotes: [obs.reason],
          claudeDesign: obs.observed,
          ...(deliveryDiagnosis ? { deliveryDiagnosis } : {}),
        };
        const directive = {
          action: "POLL_ATTACH" as const,
          reason: obs.reason,
          remainingTurnBudget: null,
        };
        ctx.store.updateTurnObservation({
          handoffId,
          turnId,
          observed: observedPayload,
          directive,
          now: new Date().toISOString(),
        });
        return ctx.inspectHandoff({ handoffId, expectedTurnId: turnId });
      }

      if (Date.now() < deadline) await delay(Math.min(150, Math.max(10, deadline - Date.now())));
      obs = undefined;
    }
  }

  async abortTurn(): Promise<HandoffResultEnvelopeV2> {
    throw new BridgeError(
      "INVALID_CONTRACT_CONFLICT",
      "An existing Claude Desktop session cannot be force-cancelled safely by the bridge. Pass localOnly=true to close local tracking without affecting the live chat.",
    );
  }

  async close(): Promise<void> {
    // Claude Desktop targets are file/CLI based with no persistent sockets.
  }
}
