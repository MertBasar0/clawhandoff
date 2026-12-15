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
import type { ClaudeDesktopTargetConfig } from "../claude-design-types.js";
import { targetFingerprint } from "../target-identity.js";
import { ClaudeDesignArtifactVerifier } from "../verifiers/index.js";
import {
  BridgeError,
  type HandoffResultEnvelopeV2,
  type ObservedResult,
  type OrchestratorAction,
  type PreflightResult,
  type SessionRecord,
  type TurnRecord,
} from "../types.js";
import type { TransportAdapter, TransportHostContext } from "./types.js";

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
    return {
      targetId: params.targetId,
      transport: "desktop",
      gatewayHealthy: false,
      targetHealthy: ready.length > 0,
      authReady: ready.length > 0,
      agentFound: sessions.length > 0,
      availableAgentIds: sessions.map((s) => `${s.title} (${s.sessionId})`),
      rivalPullRequests: await ctx.githubReconciler.findRivalPullRequests(params),
      ...(ready.length === 0
        ? {
            remediation:
              sessions.length === 0
                ? "No allowlisted Claude Desktop Code sessions were found in sessionDirectory."
                : `Allowlisted sessions found (${sessions.length}), but none are ready to send: ${sessions.map((s) => `${s.title}: ${s.sendBlockedReason ?? "not ready"}`).join("; ")}`,
          }
        : {}),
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

    const recordDispatchIfNeeded = (providerMessageId?: string) => {
      const currentTurn = ctx.requireLatestTurn(handoffId);
      if (!currentTurn.runId && (providerMessageId || currentTurn.dispatchState === "uncertain")) {
        ctx.store.recordDispatched({
          handoffId,
          turnId,
          remoteSessionKey: session.remoteSessionKey ?? `desktop:claude:${contract.desktopSessionId}`,
          remoteSessionId: contract.cliSessionId,
          runId: providerMessageId
            ? `claude-design:${providerMessageId}`
            : `claude-design:${turn.idempotencyKey}`,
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
            if (!ctx.store.claimDispatch(handoffId, turnId)) {
              throw new BridgeError("BUSY_ACTIVE_TURN", "Another coordinator owns this Claude design dispatch.");
            }
            claimed = true;
          },
          { configPath: ctx.config.configFilePath },
        );
        if (obs.providerMessageId) {
          recordDispatchIfNeeded(obs.providerMessageId);
        }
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
      obs ??= await this.verifier.verify({
        target,
        request: req,
        observerWaitExpired: false,
        configPath: ctx.config.configFilePath,
      });

      if (obs.providerMessageId) {
        recordDispatchIfNeeded(obs.providerMessageId);
      }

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
        const observedPayload: ObservedResult = {
          reachableRefVerified: false,
          reconciledPrState: "none",
          verificationNotes: [obs.reason],
          claudeDesign: obs.observed,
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

      if (Date.now() >= deadline) {
        const finalObs = await this.verifier.verify({
          target,
          request: req,
          observerWaitExpired: true,
          configPath: ctx.config.configFilePath,
        });
        const observedPayload: ObservedResult = {
          reachableRefVerified: false,
          reconciledPrState: "none",
          verificationNotes: [finalObs.reason],
          claudeDesign: finalObs.observed,
        };
        const directive = {
          action: "POLL_ATTACH" as const,
          reason: finalObs.reason,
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

      await delay(Math.min(150, Math.max(10, deadline - Date.now())));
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
