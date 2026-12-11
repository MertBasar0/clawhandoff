import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { A2AClient, type A2ATurnObservation } from "./a2a-client.js";
import { AcpSessionClient, resolveAcpLaunchCommand } from "./acp-client.js";
import { githubCloneUrl, parseCandidateRef, type CandidateRefLocation } from "./candidate-ref.js";
import {
  discoverMetadataFiles,
  locateTranscriptFile,
  normalizeDesignCanvasConfig,
  normalizeDesignFiles,
  normalizeDesignOutputDirectories,
  normalizeDesignOutputFiles,
  sameCanonicalPath,
} from "./claude-design-paths.js";
import {
  buildLocalPreSendRefusalObservation,
  compileClaudeDesignPrompt,
  listClaudeDesktopSessions,
  observeClaudeDesignTask,
  readClaudeDesktopSession,
  sendClaudeDesignTask,
  type ClaudeDesignObservationResult,
  type ClaudeDesignSendRequest,
} from "./claude-design-session.js";
import type {
  ClaudeDesignCanvasInput,
  ClaudeDesignContract,
  ClaudeDesktopTargetConfig,
  ClaudeSessionSummary,
  ExistingSessionSelector,
} from "./claude-design-types.js";
import {
  BrowserNotReady,
  BrowserUnattachedBeforeTyping,
  ChromeChat,
  isBrowserConnectFailure,
  type ChromeFailure,
  type SendOutcome,
} from "./chrome-chat.js";
import {
  browserRecoveryLimits,
  browserRestoreStep,
  decideBrowserRecovery,
  noteHealthy,
  noteReload,
  noteUnhealthy,
  type BrowserCondition,
  type BrowserPageHealth,
  type BrowserRecoveryLimits,
  type BrowserRecoveryState,
  type BrowserRecoveryStep,
} from "./browser-health.js";
import { inspectBrowserTurn, wrapBrowserNudge, wrapBrowserPrompt } from "./browser-turn.js";
import { CodexAppServerClient } from "./codex-client.js";
import { normalizeA2ABaseUrl, parseBrowserSessionRoute, sameBrowserSessionUrl } from "./config.js";
import { evaluateOrchestratorDirective } from "./directive.js";
import { buildPrettySessionUrl, OpenClawGatewayClient } from "./gateway-client.js";
import { GitVerifier } from "./git-verifier.js";
import { GitHubReconciler, type PullRequestHead } from "./github-reconciler.js";
import {
  compileAuthorizePublishPrompt,
  compileFollowupPrompt,
  compileInitialHandoffPrompt,
  parseReportedResult,
} from "./prompt-compiler.js";
import { StartExistingHandoffInputSchema, validateAndNormalizeEnvelope } from "./schema.js";
import { BridgeStore } from "./store.js";
import { contractFingerprint, targetFingerprint } from "./target-identity.js";
import {
  BridgeError,
  type A2ATargetConfig,
  type AcpTargetConfig,
  type BridgeConfig,
  type BridgeTargetConfig,
  type BrowserTargetConfig,
  type CodexTargetConfig,
  type GatewayTargetConfig,
  type HandoffResultEnvelopeV2,
  type OrchestratorAction,
  type ObservedResult,
  type PreflightResult,
  type ReportedResult,
  type SessionRecord,
  type TargetTransport,
  type TurnRecord,
} from "./types.js";

/** Why a browser turn returns without a reply, as far as the bridge knows. */
interface BrowserWaiting {
  condition: BrowserCondition;
  health: BrowserPageHealth;
  reloads: number;
}

interface BrowserPublicationCheck {
  at: number;
  note: string;
  /** GitHub shows the pull request at a head with the verified tree. */
  landed?: { url: string; headSha: string };
  /** The head moved to a commit without the verified tree. */
  foreign?: string;
}

interface IncomingDesignRequestSpec {
  targetId: string;
  targetFp: string;
  selector: ExistingSessionSelector;
  requestId: string;
  taskTitle?: string;
  brief: string;
  rawFiles: ReadonlyArray<string | { path: string; kind?: "brief" | "html" | "image" | "file"; label?: string }>;
  requestedWorkspaceRoot?: string;
  acceptanceCriteria: string[];
  rawOutputFiles: string[];
  rawOutputDirectories: string[];
  rawDesignCanvas?: ClaudeDesignCanvasInput;
  envelope?: Record<string, unknown>;
}

interface InFlightDesignStart {
  incoming: IncomingDesignRequestSpec;
  resolvedContract?: ClaudeDesignContract;
  handoffId?: string;
  promise: Promise<HandoffResultEnvelopeV2>;
}

interface DirectiveOverride {
  action: OrchestratorAction;
  reason: string;
  condition?: BrowserCondition;
}

function hasPendingReply(turn: TurnRecord): turn is TurnRecord & { rawReplyText: string; reported: ReportedResult } {
  return (turn.dispatchState === "dispatched" || turn.dispatchState === "uncertain")
    && typeof turn.rawReplyText === "string" && turn.reported !== undefined;
}

export class BridgeService {
  private readonly config: BridgeConfig;
  private readonly store: BridgeStore;
  private readonly gitVerifier: GitVerifier;
  private readonly githubReconciler: GitHubReconciler;
  private readonly browserChats = new Map<string, ChromeChat>();
  /** Last visible change per browser turn, for stall detection. */
  private readonly browserProgress = new Map<string, { progress: string; since: number }>();
  /** Nudges this process sent per browser turn, in case the chat does not show them as expected. */
  private readonly browserNudgesSent = new Map<string, number>();
  /** Turns whose nudge this process typed but could not send yet. */
  private readonly browserNudgeTyped = new Set<string>();
  /** Per browser turn: the current episode of a chat that is not ready. */
  private readonly browserRecovery = new Map<string, BrowserRecoveryState>();
  /** When a claimed request was first seen neither in the composer nor in the transcript. */
  private readonly browserUnsentSince = new Map<string, number>();
  /** The latest GitHub check of a browser turn that publishes an update. */
  private readonly browserPublicationChecks = new Map<string, BrowserPublicationCheck>();
  private readonly browserLimits: BrowserRecoveryLimits = browserRecoveryLimits();
  private readonly a2aClients = new Map<string, A2AClient>();
  private readonly codexClients = new Map<string, CodexAppServerClient>();
  private readonly acpClients = new Map<string, AcpSessionClient>();
  private readonly inFlightMutations = new Set<string>();
  private readonly inFlightStarts = new Map<string, InFlightDesignStart>();

  constructor(config: BridgeConfig) {
    this.config = config;
    const dbPath = join(config.dataDir, "bridge-state.sqlite");
    this.store = new BridgeStore(dbPath);
    this.gitVerifier = new GitVerifier(config.dataDir, config.git);
    this.githubReconciler = new GitHubReconciler(config.ghCliPath);
  }

  async close(): Promise<void> {
    this.store.close();
    await Promise.all([
      ...[...this.browserChats.values()].map((chat) => chat.close()),
      ...[...this.codexClients.values()].map((client) => client.close()),
      ...[...this.acpClients.values()].map((client) => client.close()),
    ]);
    this.browserChats.clear();
    this.codexClients.clear();
    this.acpClients.clear();
    this.a2aClients.clear();
  }

  private getTarget(targetId: string): BridgeTargetConfig {
    const target = this.config.targets[targetId];
    if (!target) {
      const known = Object.keys(this.config.targets).join(", ") || "(none configured)";
      throw new BridgeError(
        "INVALID_INPUT",
        `Unknown targetId "${targetId}". Configured targets: ${known}.`,
      );
    }
    return target;
  }

  private browser(target: BrowserTargetConfig): ChromeChat {
    const identity = parseBrowserSessionRoute(target.sessionUrl, target.basePath)?.identity ?? target.sessionUrl;
    const key = JSON.stringify([identity, target.browserMcp.command, target.browserMcp.args]);
    let chat = this.browserChats.get(key);
    if (!chat) {
      chat = new ChromeChat({ ...target.browserMcp, sessionUrl: target.sessionUrl, basePath: target.basePath,
        navigationTimeoutMs: this.browserLimits.navigationTimeoutMs });
      this.browserChats.set(key, chat);
    }
    return chat;
  }

  private a2a(target: A2ATargetConfig): A2AClient {
    const key = JSON.stringify([
      normalizeA2ABaseUrl(target.url),
      target.agentCardPath,
      target.protocolVersion,
      target.authTokenEnvVar,
      target.authHeaderName,
      target.headers,
    ]);
    let client = this.a2aClients.get(key);
    if (!client) {
      client = new A2AClient(target);
      this.a2aClients.set(key, client);
    }
    return client;
  }

  private codex(target: CodexTargetConfig): CodexAppServerClient {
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
    let client = this.codexClients.get(key);
    if (!client) {
      client = new CodexAppServerClient(target);
      this.codexClients.set(key, client);
    }
    return client;
  }

  private acp(target: AcpTargetConfig): AcpSessionClient {
    const key = JSON.stringify([
      target.targetId,
      target.agent,
      target.command,
      target.args,
      target.cwd,
      target.model,
      target.modeId,
      target.permissionMode,
    ]);
    let client = this.acpClients.get(key);
    if (!client) {
      client = new AcpSessionClient(target);
      this.acpClients.set(key, client);
    }
    return client;
  }

  private buildRemoteSessionKey(target: BridgeTargetConfig, handoffId: string): string {
    if (target.transport === "desktop") {
      throw new BridgeError("INVALID_INPUT", "Desktop targets require an explicit existing session binding.");
    }
    if (target.transport === "browser") return `browser:${target.sessionUrl}`;
    if (target.transport === "a2a") return `a2a:${normalizeA2ABaseUrl(target.url)}#${handoffId}`;
    if (target.transport === "codex") return `codex:${target.targetId}#${handoffId}`;
    if (target.transport === "acp") return `acp:${resolveAcpLaunchCommand(target).agentLabel}#${handoffId}`;
    return `agent:${target.agentId}:bridge-${handoffId.slice(5)}`;
  }

  private sessionTransport(session: SessionRecord): TargetTransport {
    const key = session.remoteSessionKey ?? "";
    if (key.startsWith("desktop:")) return "desktop";
    if (key.startsWith("browser:")) return "browser";
    if (key.startsWith("a2a:")) return "a2a";
    if (key.startsWith("codex:")) return "codex";
    if (key.startsWith("acp:")) return "acp";
    return "gateway";
  }

  private sessionMatchesTarget(session: SessionRecord, target: BridgeTargetConfig): boolean {
    const key = session.remoteSessionKey;
    if (!key) return false;
    if (target.transport === "desktop") {
      return (
        key.startsWith("desktop:claude:") &&
        (!session.targetFingerprint || session.targetFingerprint === targetFingerprint(target))
      );
    }
    if (target.transport === "browser") {
      return (
        key.startsWith("browser:") &&
        sameBrowserSessionUrl(key.slice("browser:".length), target.sessionUrl, target.basePath)
      );
    }
    if (target.transport === "a2a") {
      return key === `a2a:${normalizeA2ABaseUrl(target.url)}#${session.handoffId}`;
    }
    if (target.transport === "codex") {
      return key === `codex:${target.targetId}#${session.handoffId}`;
    }
    if (target.transport === "acp") {
      return key === `acp:${resolveAcpLaunchCommand(target).agentLabel}#${session.handoffId}`;
    }
    return (
      !key.startsWith("desktop:") &&
      !key.startsWith("browser:") &&
      !key.startsWith("a2a:") &&
      !key.startsWith("codex:") &&
      !key.startsWith("acp:")
    );
  }

  private resolveExecutionCwd(session: SessionRecord, fallbackCwd?: string): string | undefined {
    if (session.worktreeName) {
      return this.gitVerifier.worktreePath(session.handoffId, session.worktreeName);
    }
    return session.localRepoPath ?? fallbackCwd;
  }

  private targetForSession(session: SessionRecord): BridgeTargetConfig {
    const target = this.getTarget(session.targetId);
    if (!this.sessionMatchesTarget(session, target)) {
      throw new BridgeError(
        "INVALID_CONTRACT_CONFLICT",
        "The configured transport or destination differs from this handoff's recorded destination.",
      );
    }
    return target;
  }

  async listSessions(params: {
    targetId: string;
    title?: string;
  }): Promise<{ targetId: string; sessions: ClaudeSessionSummary[] }> {
    const target = this.getTarget(params.targetId);
    if (target.transport !== "desktop" || target.provider !== "claude") {
      throw new BridgeError("INVALID_INPUT", "Session discovery requires a Claude desktop target.");
    }
    return {
      targetId: params.targetId,
      sessions: listClaudeDesktopSessions(target, { title: params.title }),
    };
  }

  async readSession(params: {
    targetId: string;
    sessionId?: string;
    cliSessionId?: string;
    title?: string;
  }): Promise<ClaudeSessionSummary> {
    const target = this.getTarget(params.targetId);
    if (target.transport !== "desktop" || target.provider !== "claude") {
      throw new BridgeError("INVALID_INPUT", "Session inspection requires a Claude desktop target.");
    }
    return readClaudeDesktopSession(target, {
      sessionId: params.sessionId,
      cliSessionId: params.cliSessionId,
      title: params.title,
    }).summary;
  }

  async preflight(params: {
    targetId: string;
    repoId?: string;
    issueQuery?: string;
  }): Promise<PreflightResult> {
    const target = this.getTarget(params.targetId);
    if (target.transport === "desktop") {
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
        rivalPullRequests: await this.githubReconciler.findRivalPullRequests(params),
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
    if (target.transport === "browser") {
      await this.browser(target).read();
      return {
        targetId: params.targetId,
        transport: "browser",
        gatewayHealthy: false,
        browserReady: true,
        targetHealthy: true,
        authReady: true,
        agentFound: true,
        availableAgentIds: [target.agentId],
        rivalPullRequests: await this.githubReconciler.findRivalPullRequests(params),
      };
    }
    if (target.transport === "a2a") {
      const client = this.a2a(target);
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
        rivalPullRequests: await this.githubReconciler.findRivalPullRequests(params),
        ...(remediation ? { remediation } : {}),
      };
    }
    if (target.transport === "codex") {
      const status = await this.codex(target).preflight();
      return {
        targetId: params.targetId,
        transport: "codex",
        gatewayHealthy: false,
        targetHealthy: status.healthy,
        authReady: status.authReady,
        agentFound: status.healthy,
        availableAgentIds: ["codex"],
        rivalPullRequests: await this.githubReconciler.findRivalPullRequests(params),
        ...(status.remediation ? { remediation: status.remediation } : {}),
      };
    }
    if (target.transport === "acp") {
      let targetHealthy = false;
      let authReady = false;
      let availableAgentIds: string[] = [];
      let remediation: string | undefined;
      try {
        const status = await this.acp(target).preflight();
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
        rivalPullRequests: await this.githubReconciler.findRivalPullRequests(params),
        ...(remediation ? { remediation } : {}),
      };
    }
    const client = new OpenClawGatewayClient(target, this.config.dataDir);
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

    const rivalPullRequests = await this.githubReconciler.findRivalPullRequests({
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

  private async resolveSourceTree(
    source: { localRepoPath?: string; remoteUrlOrPath?: string; pinnedBaseCommitSha: string },
    commit: string,
  ): Promise<string> {
    if (source.localRepoPath) return this.gitVerifier.resolveLocalCommitTree(source.localRepoPath, commit);
    if (source.remoteUrlOrPath) {
      const pinned = await this.gitVerifier.verifyCandidate({
        remoteUrlOrPath: source.remoteUrlOrPath, candidateRef: commit,
        pinnedBaseCommitSha: source.pinnedBaseCommitSha,
      });
      if (pinned.baseIsAncestor && pinned.observedTreeSha) return pinned.observedTreeSha;
    }
    throw new BridgeError("INVALID_CONTRACT_CONFLICT", "Cannot resolve the pinned source tree from the configured repository.");
  }

  async startHandoff(params: {
    targetId: string;
    envelope: unknown;
    worktreeName?: string;
    waitBudgetMs?: number;
    /** @deprecated Accepted for compatibility; handoffs have no turn limit. */
    maxAutonomousTurns?: number | null;
  }): Promise<HandoffResultEnvelopeV2> {
    const normalized = validateAndNormalizeEnvelope(
      params.envelope,
      this.config.defaultPublisherOwner ?? "remote_gated",
    );
    const target = this.getTarget(params.targetId);
    if (target.transport === "desktop") {
      throw new BridgeError(
        "INVALID_INPUT",
        "Existing Claude Desktop targets must be invoked via bridge_handoff_start_existing with an explicit existingSession selector.",
      );
    }
    if ((target.transport === "browser" || target.transport === "a2a") && params.worktreeName) {
      throw new BridgeError(
        "INVALID_INPUT",
        `A ${target.transport} target cannot create a local named worktree.`,
      );
    }

    // Idempotent requestId check: never create a duplicate handoff if retried with same requestId.
    const existing = this.store.getSessionByRequestId(normalized.requestId);
    if (existing) {
      return await this.attachHandoff({
        handoffId: existing.handoffId,
        waitBudgetMs: params.waitBudgetMs,
      });
    }

    const source = normalized.gitContext;
    const immutable = normalized.mode === "publish_unchanged" || normalized.mode === "verify_only";
    const expectedTreeSha = source.expectedTreeSha ?? (immutable && source.pinnedSourceCommitSha
      ? await this.resolveSourceTree(source, source.pinnedSourceCommitSha)
      : undefined);

    const handoffId = `hoff_${randomUUID()}`;
    let isolatedWorktreePath: string | undefined;
    let effectiveLocalRepoPath = source.localRepoPath;
    if (params.worktreeName && (target.transport === "codex" || target.transport === "acp")) {
      const worktreeSourceRepo = source.localRepoPath ?? target.cwd;
      if (!worktreeSourceRepo) {
        throw new BridgeError(
          "INVALID_INPUT",
          `Creating a local isolated worktree for ${target.transport} target "${params.targetId}" requires gitContext.localRepoPath or target.cwd.`,
        );
      }
      isolatedWorktreePath = await this.gitVerifier.ensureIsolatedWorktree({
        sourceRepoPath: worktreeSourceRepo,
        handoffId,
        worktreeName: params.worktreeName,
        checkoutCommitSha: source.pinnedSourceCommitSha ?? source.pinnedBaseCommitSha,
      });
      effectiveLocalRepoPath = worktreeSourceRepo;
    }

    const envelopeWithTree = {
      ...normalized,
      gitContext: {
        ...normalized.gitContext,
        ...(effectiveLocalRepoPath ? { localRepoPath: effectiveLocalRepoPath } : {}),
        ...(expectedTreeSha ? { expectedTreeSha } : {}),
      },
    };

    const turnId = `turn_${randomUUID()}`;
    const idempotencyKey = `idem_${randomUUID()}`;
    const now = new Date().toISOString();

    const promptText = compileInitialHandoffPrompt({
      handoffId,
      envelope: envelopeWithTree,
      isolatedWorktreePath,
    });

    const remoteSessionKey = this.buildRemoteSessionKey(target, handoffId);
    const isGateway = target.transport === undefined || target.transport === "gateway";
    const createRpcParams = isGateway
      ? {
          key: remoteSessionKey,
          agentId: target.agentId,
          label: envelopeWithTree.title,
          message: promptText,
          idempotencyKey,
          projectId: target.projectId,
          worktreeBaseRef: envelopeWithTree.gitContext.pinnedBaseCommitSha,
          worktreeName: params.worktreeName,
        }
      : undefined;
    const initialRemoteSessionUrl =
      target.transport === "browser"
        ? target.sessionUrl
        : target.transport === "a2a"
          ? normalizeA2ABaseUrl(target.url)
          : undefined;

    const sessionRecord: SessionRecord = {
      handoffId,
      requestId: envelopeWithTree.requestId,
      workspaceId: envelopeWithTree.workspaceId,
      targetId: params.targetId,
      title: envelopeWithTree.title,
      mode: envelopeWithTree.mode,
      publisherOwner: envelopeWithTree.publisherOwner,
      repoId: envelopeWithTree.gitContext.repoId,
      localRepoPath: effectiveLocalRepoPath,
      remoteUrlOrPath: envelopeWithTree.gitContext.remoteUrlOrPath,
      pinnedBaseCommitSha: envelopeWithTree.gitContext.pinnedBaseCommitSha,
      pinnedSourceCommitSha: envelopeWithTree.gitContext.pinnedSourceCommitSha,
      sourceRemoteRef: envelopeWithTree.gitContext.sourceRemoteRef,
      expectedTreeSha,
      lockedPaths: envelopeWithTree.gitContext.lockedPaths ?? [],
      envelope: envelopeWithTree,
      worktreeName: params.worktreeName,
      remoteSessionKey,
      remoteSessionUrl: initialRemoteSessionUrl,
      lifecycleStatus: "running",
      maxAutonomousTurns: null,
      sameBlockerStreak: 0,
      createdAt: now,
      updatedAt: now,
    };

    // Write-ahead persistence BEFORE network call.
    this.store.createInitialIntent({
      session: sessionRecord,
      turn: {
        turnId,
        idempotencyKey,
        promptText,
        createParamsJson: createRpcParams ? JSON.stringify(createRpcParams) : undefined,
        now,
      },
    });

    return await this.attachHandoff({
      handoffId,
      waitBudgetMs: params.waitBudgetMs,
    });
  }

  private assertDesignFilesAndOutputsMatch(
    requestId: string,
    expectedRoot: string,
    expectedFiles: ReadonlyArray<{ matchKey: string; kind: string; label?: string }>,
    expectedCriteria: ReadonlyArray<string>,
    expectedOutputFiles: ReadonlyArray<{ matchKey: string }>,
    expectedOutputDirs: ReadonlyArray<{ matchKey: string }>,
    incoming: IncomingDesignRequestSpec,
  ): void {
    const normalizedIncomingFiles = normalizeDesignFiles(incoming.rawFiles, expectedRoot);
    const sameFiles =
      normalizedIncomingFiles.length === expectedFiles.length &&
      normalizedIncomingFiles.every(
        (f, i) =>
          f.matchKey === expectedFiles[i]!.matchKey &&
          f.kind === expectedFiles[i]!.kind &&
          (f.label ?? "") === (expectedFiles[i]!.label ?? ""),
      );
    if (!sameFiles) {
      throw new BridgeError(
        "INVALID_CONTRACT_CONFLICT",
        `requestId "${requestId}" already exists with a different file list, kind, or file label.`,
      );
    }

    const sameCriteria =
      incoming.acceptanceCriteria.length === expectedCriteria.length &&
      incoming.acceptanceCriteria.every((c, i) => c === expectedCriteria[i]);
    if (!sameCriteria) {
      throw new BridgeError(
        "INVALID_CONTRACT_CONFLICT",
        `requestId "${requestId}" already exists with different acceptanceCriteria.`,
      );
    }

    const normalizedIncomingOutputFiles = normalizeDesignOutputFiles(
      incoming.rawOutputFiles,
      expectedRoot,
    );
    const sameOutputFiles =
      normalizedIncomingOutputFiles.length === expectedOutputFiles.length &&
      normalizedIncomingOutputFiles.every((o, i) => o.matchKey === expectedOutputFiles[i]!.matchKey);
    if (!sameOutputFiles) {
      throw new BridgeError(
        "INVALID_CONTRACT_CONFLICT",
        `requestId "${requestId}" already exists with different outputFiles.`,
      );
    }

    const normalizedIncomingOutputDirs = normalizeDesignOutputDirectories(
      incoming.rawOutputDirectories,
      expectedRoot,
    );
    const sameOutputDirs =
      normalizedIncomingOutputDirs.length === expectedOutputDirs.length &&
      normalizedIncomingOutputDirs.every((d, i) => d.matchKey === expectedOutputDirs[i]!.matchKey);
    if (!sameOutputDirs) {
      throw new BridgeError(
        "INVALID_CONTRACT_CONFLICT",
        `requestId "${requestId}" already exists with different outputDirectories.`,
      );
    }
  }

  private assertDesignContractMatches(
    existing: {
      handoffId: string;
      requestId: string;
      targetId: string;
      targetFingerprint?: string;
      bound?: ClaudeDesignContract;
    },
    incoming: IncomingDesignRequestSpec,
  ): void {
    const bound = existing.bound;
    if (
      !bound ||
      existing.targetId !== incoming.targetId ||
      (existing.targetFingerprint && existing.targetFingerprint !== incoming.targetFp)
    ) {
      throw new BridgeError(
        "INVALID_CONTRACT_CONFLICT",
        `requestId "${existing.requestId}" already belongs to a different target or contract; refusing to retarget.`,
      );
    }
    if (bound.contractVersion !== 2 || !Array.isArray(bound.acceptanceCriteria)) {
      throw new BridgeError(
        "INVALID_CONTRACT_CONFLICT",
        `requestId "${existing.requestId}" belongs to an earlier persisted delivery (${existing.handoffId}) that lacks full prompt-contract fields required for safe equality verification. Refusing to map a new request onto it.`,
        `Inspect or observe the original delivery directly via bridge_handoff_attach({ handoffId: "${existing.handoffId}" }) or clawhandoff handoff-attach --handoff-id ${existing.handoffId}.`,
      );
    }
    const selector = incoming.selector;
    if (selector.sessionId && selector.sessionId.toLowerCase() !== bound.desktopSessionId.toLowerCase()) {
      throw new BridgeError(
        "INVALID_CONTRACT_CONFLICT",
        `requestId "${existing.requestId}" is already bound to session "${bound.desktopSessionId}", not "${selector.sessionId}".`,
      );
    }
    if (selector.cliSessionId && selector.cliSessionId.toLowerCase() !== bound.cliSessionId.toLowerCase()) {
      throw new BridgeError(
        "INVALID_CONTRACT_CONFLICT",
        `requestId "${existing.requestId}" is already bound to cliSessionId "${bound.cliSessionId}", not "${selector.cliSessionId}".`,
      );
    }
    if (selector.title && selector.title.trim() !== bound.chatTitle) {
      throw new BridgeError(
        "INVALID_CONTRACT_CONFLICT",
        `requestId "${existing.requestId}" is already bound to chat "${bound.chatTitle}", not "${selector.title}".`,
      );
    }
    if (selector.expectedCwd && !sameCanonicalPath(selector.expectedCwd, bound.expectedCwd)) {
      throw new BridgeError(
        "INVALID_CONTRACT_CONFLICT",
        `requestId "${existing.requestId}" is already bound to workspace "${bound.expectedCwd}", not "${selector.expectedCwd}".`,
      );
    }
    if (
      selector.expectedParentSessionId !== undefined &&
      selector.expectedParentSessionId !== bound.parentSessionId
    ) {
      throw new BridgeError(
        "INVALID_CONTRACT_CONFLICT",
        `requestId "${existing.requestId}" is already bound to a different parent session.`,
      );
    }
    if (
      selector.expectedRootSessionId !== undefined &&
      selector.expectedRootSessionId !== bound.rootSessionId
    ) {
      throw new BridgeError(
        "INVALID_CONTRACT_CONFLICT",
        `requestId "${existing.requestId}" is already bound to a different root session.`,
      );
    }
    if (
      incoming.requestedWorkspaceRoot &&
      !sameCanonicalPath(incoming.requestedWorkspaceRoot, bound.workspaceRoot)
    ) {
      throw new BridgeError(
        "INVALID_CONTRACT_CONFLICT",
        `requestId "${existing.requestId}" is already bound to workspaceRoot "${bound.workspaceRoot}", not "${incoming.requestedWorkspaceRoot}".`,
      );
    }
    if ((incoming.taskTitle ?? "") !== (bound.taskTitle ?? "")) {
      throw new BridgeError(
        "INVALID_CONTRACT_CONFLICT",
        `requestId "${existing.requestId}" already exists with a different task title.`,
      );
    }
    if (incoming.brief !== bound.brief) {
      throw new BridgeError(
        "INVALID_CONTRACT_CONFLICT",
        `requestId "${existing.requestId}" already exists with a different brief/content.`,
      );
    }
    this.assertDesignFilesAndOutputsMatch(
      existing.requestId,
      bound.workspaceRoot,
      bound.files,
      bound.acceptanceCriteria,
      bound.outputFiles ?? [],
      bound.outputDirectories ?? [],
      incoming,
    );

    const expectedFallbackTitle = incoming.taskTitle ?? `Design handoff: ${bound.chatTitle}`;
    const incomingCanvas = normalizeDesignCanvasConfig(
      incoming.rawDesignCanvas,
      expectedFallbackTitle,
    );
    const boundCanvas = bound.designCanvas;
    if (
      Boolean(incomingCanvas) !== Boolean(boundCanvas) ||
      (incomingCanvas &&
        boundCanvas &&
        (incomingCanvas.typeSlug !== boundCanvas.typeSlug ||
          incomingCanvas.title !== boundCanvas.title))
    ) {
      throw new BridgeError(
        "INVALID_CONTRACT_CONFLICT",
        `requestId "${existing.requestId}" already exists with different designCanvas settings.`,
      );
    }
  }

  private assertInFlightDesignRequestMatches(
    active: InFlightDesignStart,
    incoming: IncomingDesignRequestSpec,
  ): void {
    if (active.resolvedContract) {
      this.assertDesignContractMatches(
        {
          handoffId: active.handoffId ?? "(in-flight)",
          requestId: incoming.requestId,
          targetId: active.incoming.targetId,
          targetFingerprint: active.incoming.targetFp,
          bound: active.resolvedContract,
        },
        incoming,
      );
      return;
    }

    const first = active.incoming;
    if (first.targetId !== incoming.targetId || first.targetFp !== incoming.targetFp) {
      throw new BridgeError(
        "INVALID_CONTRACT_CONFLICT",
        `Concurrent call with requestId "${incoming.requestId}" targets a different Claude target.`,
      );
    }
    if (
      (first.selector.sessionId?.toLowerCase() ?? "") !== (incoming.selector.sessionId?.toLowerCase() ?? "") ||
      (first.selector.cliSessionId?.toLowerCase() ?? "") !== (incoming.selector.cliSessionId?.toLowerCase() ?? "") ||
      (first.selector.title?.trim() ?? "") !== (incoming.selector.title?.trim() ?? "") ||
      Boolean(first.selector.expectedCwd) !== Boolean(incoming.selector.expectedCwd) ||
      (first.selector.expectedCwd &&
        incoming.selector.expectedCwd &&
        !sameCanonicalPath(first.selector.expectedCwd, incoming.selector.expectedCwd)) ||
      first.selector.expectedParentSessionId !== incoming.selector.expectedParentSessionId ||
      first.selector.expectedRootSessionId !== incoming.selector.expectedRootSessionId ||
      first.selector.expectedRevision !== incoming.selector.expectedRevision
    ) {
      throw new BridgeError(
        "INVALID_CONTRACT_CONFLICT",
        `Concurrent call with requestId "${incoming.requestId}" specifies a different target session selector.`,
      );
    }
    if (
      Boolean(first.requestedWorkspaceRoot) !== Boolean(incoming.requestedWorkspaceRoot) ||
      (first.requestedWorkspaceRoot &&
        incoming.requestedWorkspaceRoot &&
        !sameCanonicalPath(first.requestedWorkspaceRoot, incoming.requestedWorkspaceRoot))
    ) {
      throw new BridgeError(
        "INVALID_CONTRACT_CONFLICT",
        `Concurrent call with requestId "${incoming.requestId}" specifies a different workspaceRoot.`,
      );
    }
    if ((first.taskTitle ?? "") !== (incoming.taskTitle ?? "")) {
      throw new BridgeError(
        "INVALID_CONTRACT_CONFLICT",
        `Concurrent call with requestId "${incoming.requestId}" specifies a different task title.`,
      );
    }
    if (first.brief !== incoming.brief) {
      throw new BridgeError(
        "INVALID_CONTRACT_CONFLICT",
        `Concurrent call with requestId "${incoming.requestId}" carries a different brief/content.`,
      );
    }
    const commonRoot =
      first.requestedWorkspaceRoot ??
      first.selector.expectedCwd ??
      incoming.requestedWorkspaceRoot ??
      incoming.selector.expectedCwd;
    if (commonRoot) {
      const expectedFiles = normalizeDesignFiles(first.rawFiles, commonRoot);
      const expectedOutFiles = normalizeDesignOutputFiles(first.rawOutputFiles, commonRoot);
      const expectedOutDirs = normalizeDesignOutputDirectories(first.rawOutputDirectories, commonRoot);
      this.assertDesignFilesAndOutputsMatch(
        incoming.requestId,
        commonRoot,
        expectedFiles,
        first.acceptanceCriteria,
        expectedOutFiles,
        expectedOutDirs,
        incoming,
      );
    } else {
      const sameCriteria =
        first.acceptanceCriteria.length === incoming.acceptanceCriteria.length &&
        first.acceptanceCriteria.every((c, i) => c === incoming.acceptanceCriteria[i]);
      const sameRawFiles =
        first.rawFiles.length === incoming.rawFiles.length &&
        JSON.stringify(first.rawFiles) === JSON.stringify(incoming.rawFiles);
      const sameOutputs =
        JSON.stringify(first.rawOutputFiles) === JSON.stringify(incoming.rawOutputFiles) &&
        JSON.stringify(first.rawOutputDirectories) === JSON.stringify(incoming.rawOutputDirectories);
      if (!sameCriteria || !sameRawFiles || !sameOutputs) {
        throw new BridgeError(
          "INVALID_CONTRACT_CONFLICT",
          `Concurrent call with requestId "${incoming.requestId}" carries different files, file labels, acceptanceCriteria, or output targets.`,
        );
      }
    }
    if (
      contractFingerprint(first.envelope ?? null) !== contractFingerprint(incoming.envelope ?? null)
    ) {
      throw new BridgeError(
        "INVALID_CONTRACT_CONFLICT",
        `Concurrent call with requestId "${incoming.requestId}" carries a different envelope contract.`,
      );
    }
    const commonFallbackTitle =
      first.taskTitle ??
      (first.selector.title ? `Design handoff: ${first.selector.title.trim()}` : "Design Canvas");
    const firstCanvas = normalizeDesignCanvasConfig(first.rawDesignCanvas, commonFallbackTitle);
    const incomingCanvas = normalizeDesignCanvasConfig(
      incoming.rawDesignCanvas,
      commonFallbackTitle,
    );
    if (
      Boolean(firstCanvas) !== Boolean(incomingCanvas) ||
      (firstCanvas &&
        incomingCanvas &&
        (firstCanvas.typeSlug !== incomingCanvas.typeSlug ||
          firstCanvas.title !== incomingCanvas.title))
    ) {
      throw new BridgeError(
        "INVALID_CONTRACT_CONFLICT",
        `Concurrent call with requestId "${incoming.requestId}" carries different designCanvas settings.`,
      );
    }
  }

  private assertExistingDesignRequestMatches(
    existing: SessionRecord,
    incoming: IncomingDesignRequestSpec,
  ): void {
    this.assertDesignContractMatches(
      {
        handoffId: existing.handoffId,
        requestId: existing.requestId,
        targetId: existing.targetId,
        targetFingerprint: existing.targetFingerprint,
        bound: existing.envelope.claudeDesign,
      },
      incoming,
    );
  }

  /**
   * Starts or idempotently attaches to a durable design handoff targeting an allowlisted existing
   * Claude Desktop Code conversation. Never broadens permissions or uses UI/focus/clipboard automation.
   */
  async startExistingHandoff(rawParams: unknown): Promise<HandoffResultEnvelopeV2> {
    const parsed = StartExistingHandoffInputSchema.safeParse(rawParams);
    if (!parsed.success) {
      throw new BridgeError(
        "INVALID_INPUT",
        `Invalid startExistingHandoff input: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
      );
    }
    const params = parsed.data;
    const target = this.getTarget(params.targetId);
    if (target.transport !== "desktop" || target.provider !== "claude") {
      throw new BridgeError(
        "INVALID_INPUT",
        `Target "${params.targetId}" is not a Claude desktop target.`,
      );
    }

    const requestId = params.designTask ? params.designTask.requestId : params.envelope!.requestId;
    const brief = params.designTask ? params.designTask.brief : params.envelope!.outcome;
    const rawFiles = params.designTask ? params.designTask.files : params.files ?? [];
    const requestedWorkspaceRoot = params.designTask?.workspaceRoot ?? params.workspaceRoot;
    const acceptanceCriteria = params.designTask
      ? (params.designTask.acceptanceCriteria ?? [])
      : (params.envelope?.acceptanceCriteria ?? []);
    const rawOutputFiles = params.designTask
      ? (params.designTask.outputFiles ?? [])
      : (params.outputFiles ?? []);
    const rawOutputDirectories = params.designTask
      ? (params.designTask.outputDirectories ?? [])
      : (params.outputDirectories ?? []);
    const rawDesignCanvas = params.designTask?.designCanvas ?? params.designCanvas;
    const taskTitle = params.designTask ? params.designTask.title : params.envelope?.title;
    const targetFp = targetFingerprint(target);

    const incomingSpec: IncomingDesignRequestSpec = {
      targetId: params.targetId,
      targetFp,
      selector: params.existingSession,
      requestId,
      ...(taskTitle !== undefined ? { taskTitle } : {}),
      brief,
      rawFiles,
      ...(requestedWorkspaceRoot !== undefined ? { requestedWorkspaceRoot } : {}),
      acceptanceCriteria,
      rawOutputFiles,
      rawOutputDirectories,
      ...(rawDesignCanvas !== undefined ? { rawDesignCanvas } : {}),
      ...(params.envelope ? { envelope: params.envelope as unknown as Record<string, unknown> } : {}),
    };

    // Check in-process single-flight starts BEFORE SQLite so concurrent calls with the same
    // requestId run the exact same prompt-contract equality check and coalesce onto one dispatch.
    const activeStart = this.inFlightStarts.get(requestId);
    if (activeStart) {
      this.assertInFlightDesignRequestMatches(activeStart, incomingSpec);
      return await activeStart.promise;
    }

    // Check already-persisted requestId immediately (strict conflict check before touching live provider).
    const persisted = this.store.getSessionByRequestId(requestId);
    if (persisted) {
      this.assertExistingDesignRequestMatches(persisted, incomingSpec);
      return await this.attachHandoff({
        handoffId: persisted.handoffId,
        waitBudgetMs: params.waitBudgetMs,
      });
    }

    const entry: InFlightDesignStart = {
      incoming: incomingSpec,
      promise: undefined as unknown as Promise<HandoffResultEnvelopeV2>,
    };
    const promise = this.startExistingHandoffSingleFlight({
      target,
      incoming: incomingSpec,
      inFlightEntry: entry,
      params,
    });
    entry.promise = promise;
    this.inFlightStarts.set(requestId, entry);
    try {
      return await promise;
    } finally {
      if (this.inFlightStarts.get(requestId)?.promise === promise) {
        this.inFlightStarts.delete(requestId);
      }
    }
  }

  private async startExistingHandoffSingleFlight(ctx: {
    target: ClaudeDesktopTargetConfig;
    incoming: IncomingDesignRequestSpec;
    inFlightEntry: InFlightDesignStart;
    params: ReturnType<typeof StartExistingHandoffInputSchema.parse>;
  }): Promise<HandoffResultEnvelopeV2> {
    const { target, incoming, inFlightEntry, params } = ctx;
    const {
      targetFp,
      requestId,
      brief,
      rawFiles,
      requestedWorkspaceRoot,
      acceptanceCriteria,
      rawOutputFiles,
      rawOutputDirectories,
      rawDesignCanvas,
      taskTitle,
    } = incoming;

    // Resolve and verify the exact allowlisted open Claude Desktop Code chat before creating intent.
    const resolved = readClaudeDesktopSession(target, params.existingSession);
    const summary = resolved.summary;
    if (!summary.canSend || !resolved.transcriptFile) {
      throw new BridgeError(
        "TARGET_UNAVAILABLE",
        `Cannot send to Claude Desktop chat "${summary.title}" (${summary.sessionId}): ${summary.sendBlockedReason ?? "not ready"}. Zero messages were sent.`,
        `Verify "${summary.title}" (sessionId=${summary.sessionId}, cliSessionId=${summary.cliSessionId}, cwd=${summary.cwd}) is open, uniquely titled, and idle.`,
      );
    }

    if (target.allowedWorkspaces && target.allowedWorkspaces.length > 0) {
      const workspaceAllowed = target.allowedWorkspaces.some((allowed) =>
        sameCanonicalPath(summary.cwd, allowed),
      );
      if (!workspaceAllowed) {
        throw new BridgeError(
          "INVALID_CONTRACT_CONFLICT",
          `Target chat "${summary.title}" workspace "${summary.cwd}" is outside this target's allowedWorkspaces. Zero messages were sent.`,
        );
      }
    }

    const workspaceRoot = requestedWorkspaceRoot ?? summary.cwd;
    const normalizedFiles = normalizeDesignFiles(rawFiles, workspaceRoot);
    const normalizedOutputFiles = normalizeDesignOutputFiles(rawOutputFiles, workspaceRoot);
    const normalizedOutputDirectories = normalizeDesignOutputDirectories(
      rawOutputDirectories,
      workspaceRoot,
    );
    const normalizedDesignCanvas = normalizeDesignCanvasConfig(
      rawDesignCanvas,
      taskTitle ?? `Design handoff: ${summary.title}`,
    );

    const designContract: ClaudeDesignContract = {
      kind: "claude_design",
      contractVersion: 2,
      desktopSessionId: summary.sessionId,
      cliSessionId: summary.cliSessionId,
      chatTitle: summary.title,
      expectedCwd: summary.cwd,
      parentSessionId: summary.parentId,
      rootSessionId: summary.rootId,
      ...(taskTitle !== undefined ? { taskTitle } : {}),
      brief,
      workspaceRoot,
      files: normalizedFiles,
      acceptanceCriteria,
      outputFiles: normalizedOutputFiles,
      outputDirectories: normalizedOutputDirectories,
      ...(normalizedDesignCanvas ? { designCanvas: normalizedDesignCanvas } : {}),
    };
    inFlightEntry.resolvedContract = designContract;

    const envelope = params.envelope
      ? validateAndNormalizeEnvelope(
          { ...params.envelope, publisherOwner: params.envelope.publisherOwner ?? "none" },
          "none",
        )
      : validateAndNormalizeEnvelope(
          {
            schemaVersion: "0.2",
            requestId,
            workspaceId: summary.cwd,
            title: params.designTask?.title ?? `Design handoff: ${summary.title}`,
            outcome: brief.length >= 10 ? brief.slice(0, 4_000) : `${brief} (design task)`.padEnd(10, "."),
            mode: "implement",
            publisherOwner: "none",
            gitContext: {
              repoId: "local/claude-design",
              pinnedBaseCommitSha: "0".repeat(40),
            },
            requestedCapabilities: {
              allowCodeEdit: true,
              allowBranchPush: false,
              allowManagedPublishStage: false,
            },
            advisoryInstructions: [],
            priorEvidence: [],
            acceptanceCriteria:
              params.designTask?.acceptanceCriteria && params.designTask.acceptanceCriteria.length > 0
                ? params.designTask.acceptanceCriteria
                : [
                    "Target chat receives the request in its existing context without UI focus disruption.",
                    "Per-file Read evidence is corroborated in the same native turn.",
                    "Concrete same-turn design decision or verified first output is recorded.",
                  ],
          },
          "none",
        );

    if (
      envelope.publisherOwner !== "none" ||
      envelope.requestedCapabilities.allowBranchPush ||
      envelope.requestedCapabilities.allowManagedPublishStage
    ) {
      throw new BridgeError(
        "INVALID_CONTRACT_CONFLICT",
        "Claude desktop design handoffs are local-only (publisherOwner must be 'none', without branch push or publish stage).",
      );
    }

    const fullEnvelope = { ...envelope, claudeDesign: designContract };
    const handoffId = `hoff_${randomUUID()}`;
    inFlightEntry.handoffId = handoffId;
    const turnId = `turn_${randomUUID()}`;
    const idempotencyKey = `idem_${randomUUID()}`;
    const now = new Date().toISOString();
    const promptText = compileClaudeDesignPrompt({
      handoffId,
      requestId,
      brief,
      workspaceRoot,
      files: normalizedFiles,
      acceptanceCriteria,
      outputFiles: normalizedOutputFiles,
      outputDirectories: normalizedOutputDirectories,
      ...(normalizedDesignCanvas ? { designCanvas: normalizedDesignCanvas } : {}),
    });

    const reqFp = contractFingerprint({
      targetId: params.targetId,
      targetFp,
      requestId,
      designContract,
    });

    const remoteSessionKey = `desktop:claude:${summary.sessionId}`;
    const createParams = {
      metadataFile: resolved.metadataFile,
      transcriptFile: resolved.transcriptFile,
      selectedRevision: summary.revision,
    };

    const sessionRecord: SessionRecord = {
      handoffId,
      requestId,
      workspaceId: fullEnvelope.workspaceId,
      targetId: params.targetId,
      title: fullEnvelope.title,
      mode: fullEnvelope.mode,
      publisherOwner: "none",
      repoId: fullEnvelope.gitContext.repoId,
      pinnedBaseCommitSha: fullEnvelope.gitContext.pinnedBaseCommitSha,
      lockedPaths: fullEnvelope.gitContext.lockedPaths ?? [],
      envelope: fullEnvelope,
      remoteSessionKey,
      remoteSessionId: summary.cliSessionId,
      targetFingerprint: targetFp,
      requestFingerprint: reqFp,
      existingSession: {
        sessionId: summary.sessionId,
        cliSessionId: summary.cliSessionId,
        title: summary.title,
        expectedCwd: summary.cwd,
        expectedParentSessionId: summary.parentId,
        expectedRootSessionId: summary.rootId,
        expectedRevision: summary.revision,
      },
      lifecycleStatus: "running",
      maxAutonomousTurns: null,
      sameBlockerStreak: 0,
      createdAt: now,
      updatedAt: now,
    };

    try {
      this.store.createInitialIntent({
        session: sessionRecord,
        turn: {
          turnId,
          idempotencyKey,
          promptText,
          createParamsJson: JSON.stringify(createParams),
          now,
        },
      });
    } catch (err) {
      // Cross-process race on UNIQUE(request_id): verify contract equality and attach without resending.
      const winner = this.store.getSessionByRequestId(requestId);
      if (winner) {
        this.assertExistingDesignRequestMatches(winner, incoming);
        return await this.attachHandoff({
          handoffId: winner.handoffId,
          waitBudgetMs: params.waitBudgetMs,
        });
      }
      throw err;
    }

    return await this.attachHandoff({
      handoffId,
      waitBudgetMs: params.waitBudgetMs,
    });
  }

  /** Read one consistent local snapshot without contacting the target, Git, or GitHub. */
  inspectHandoff(params: { handoffId: string; expectedTurnId?: string }): HandoffResultEnvelopeV2 {
    return this.store.withTransaction(() => {
      const session = this.requireSession(params.handoffId);
      const turn = this.requireLatestTurn(params.handoffId, params.expectedTurnId);
      return this.buildEnvelopeFromRecords(session, turn);
    }, "read");
  }

  /** Unlike attach, a retry can never issue a prompt or operate on a replacement turn. */
  async retryVerification(params: { handoffId: string; turnId: string }): Promise<HandoffResultEnvelopeV2> {
    const session = this.requireSession(params.handoffId);
    const turn = this.requireLatestTurn(params.handoffId);
    if (turn.turnId !== params.turnId) {
      throw new BridgeError("INVALID_CONTRACT_CONFLICT", "The selected verification belongs to an earlier turn.");
    }
    if (!hasPendingReply(turn)) {
      if (turn.dispatchState === "settled" && turn.rawReplyText) return this.buildEnvelopeFromRecords(session, turn);
      throw new BridgeError("INVALID_INPUT", "This turn has no reply awaiting verification.");
    }
    if (this.inFlightMutations.has(params.handoffId)) {
      throw new BridgeError("BUSY_ACTIVE_TURN", "This handoff is already being processed.");
    }
    this.inFlightMutations.add(params.handoffId);
    try {
      return await this.verifyCheckpoint(session, turn);
    } finally {
      this.inFlightMutations.delete(params.handoffId);
    }
  }

  async attachHandoff(params: {
    handoffId: string;
    expectedTurnId?: string;
    waitBudgetMs?: number;
  }): Promise<HandoffResultEnvelopeV2> {
    const session = this.requireSession(params.handoffId);
    const latestTurn = this.requireLatestTurn(params.handoffId, params.expectedTurnId);

    if (latestTurn.dispatchState === "aborted") return this.buildEnvelopeFromRecords(session, latestTurn);
    if (
      (latestTurn.dispatchState === "settled" ||
        latestTurn.dispatchState === "failed") &&
      latestTurn.observed &&
      latestTurn.directive
    ) {
      return this.buildEnvelopeFromRecords(session, latestTurn);
    }

    if (this.inFlightMutations.has(params.handoffId)) {
      throw new BridgeError(
        "BUSY_ACTIVE_TURN",
        `Another operation is currently reconciling or dispatching handoff "${params.handoffId}".`,
      );
    }

    this.inFlightMutations.add(params.handoffId);
    try {
      if (hasPendingReply(latestTurn)) return await this.verifyCheckpoint(session, latestTurn);
      const target = this.targetForSession(session);
      const waitBudgetMs = params.waitBudgetMs ?? this.config.defaultWaitBudgetMs ?? 30_000;
      if (target.transport === "desktop") {
        return await this.attachClaudeDesktopTurn(session, latestTurn, target, waitBudgetMs);
      }
      if (target.transport === "browser") {
        return await this.attachBrowserTurn(session, latestTurn, target, waitBudgetMs);
      }
      if (target.transport === "a2a") {
        return await this.attachA2ATurn(session, latestTurn, target, waitBudgetMs);
      }
      if (target.transport === "codex") {
        return await this.attachCodexTurn(session, latestTurn, target, waitBudgetMs);
      }
      if (target.transport === "acp") {
        return await this.attachAcpTurn(session, latestTurn, target, waitBudgetMs);
      }
      const client = new OpenClawGatewayClient(target, this.config.dataDir);
      const deadline = Date.now() + waitBudgetMs;

      // Only a prepared intent may be sent; reconcile uncertain submissions by reading.
      let activeSession = this.requireSession(params.handoffId);
      let activeTurn = this.requireLatestTurn(params.handoffId);

      if (!activeTurn.runId) {
        await this.reconcileUndispatchedTurn(activeSession, activeTurn, target, client);
        activeSession = this.requireSession(params.handoffId);
        activeTurn = this.requireLatestTurn(params.handoffId);
      }

      if (activeTurn.dispatchState === "settled" || activeTurn.dispatchState === "failed" || activeTurn.dispatchState === "aborted") {
        return this.buildEnvelopeFromRecords(activeSession, activeTurn);
      }

      if (!activeTurn.runId || !activeSession.remoteSessionKey) {
        return this.buildRunningOrUncertainResult(activeSession, activeTurn);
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
      if (!runFailedError && !terminalReplyText && activeSession.remoteSessionId &&
          (latestTurn.runId || runSettled || waitRecordMissing)) {
        const history = await client.readHistory(activeSession.remoteSessionKey, activeSession.remoteSessionId);
        if (history.sessionKey === activeSession.remoteSessionKey && history.sessionId === activeSession.remoteSessionId) {
          if (!runSettled && history.lastTerminalRun?.id === activeTurn.runId) {
            runSettled = true;
            if (history.lastTerminalRun.status !== "done") runFailedError = `Remote run ended with status ${history.lastTerminalRun.status}.`;
          }
          if (runSettled && !runFailedError) {
            terminalReplyText = [...history.messages].reverse()
              .find((m) => m.finalAnswer && m.runId === activeTurn.runId && m.text.trim())?.text;
          }
        }
      }
      if (!runSettled) {
        if (waitRecordMissing) {
          this.store.markTurnUncertain({ handoffId: activeSession.handoffId, turnId: activeTurn.turnId,
            errorText: "Gateway no longer has this run's wait record or exact terminal history. Inspect the bound session before continuing.", now: new Date().toISOString() });
          return this.buildRunningOrUncertainResult(this.requireSession(activeSession.handoffId), this.requireLatestTurn(activeSession.handoffId));
        }
        return this.buildRunningOrUncertainResult(activeSession, activeTurn);
      }

      // Phase 3: Run settled — correlate exact turn reply from chat.history + verify Git & PR state.
      return await this.finalizeSettledTurn({
        session: activeSession,
        turn: activeTurn,
        terminalReplyText,
        runFailedError,
      });
    } finally {
      this.inFlightMutations.delete(params.handoffId);
    }
  }

  private async attachClaudeDesktopTurn(
    session: SessionRecord,
    turn: TurnRecord,
    target: ClaudeDesktopTargetConfig,
    waitBudgetMs: number,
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
      target.controlDirectory ?? join(this.config.dataDir, "claude-design", target.targetId);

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
      const currentTurn = this.requireLatestTurn(handoffId);
      if (!currentTurn.runId && (providerMessageId || currentTurn.dispatchState === "uncertain")) {
        this.store.recordDispatched({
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
            if (!this.store.claimDispatch(handoffId, turnId)) {
              throw new BridgeError("BUSY_ACTIVE_TURN", "Another coordinator owns this Claude design dispatch.");
            }
            claimed = true;
          },
          { configPath: this.config.configFilePath },
        );
        if (obs.providerMessageId) {
          recordDispatchIfNeeded(obs.providerMessageId);
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (!claimed && this.requireLatestTurn(handoffId).dispatchState === "prepared") {
          // Confirmed pre-send local refusal (zero messages sent!).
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
            configPath: this.config.configFilePath,
          });
          this.store.settleTurn({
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
          return this.buildEnvelopeFromRecords(
            this.requireSession(handoffId),
            this.requireLatestTurn(handoffId),
          );
        }
        // Claim was already crossed: never resend, observe durable state instead!
        obs = await observeClaudeDesignTask(target, req, {
          observerWaitExpired: false,
          configPath: this.config.configFilePath,
        });
      }
    }

    const deadline = Date.now() + waitBudgetMs;
    for (;;) {
      obs ??= await observeClaudeDesignTask(target, req, {
        observerWaitExpired: false,
        configPath: this.config.configFilePath,
      });

      if (obs.providerMessageId) {
        recordDispatchIfNeeded(obs.providerMessageId);
      }

      if (obs.state === "completed") {
        const designStarted = obs.observed.milestones.designStarted.observed;
        const action: OrchestratorAction = designStarted ? "COMPLETE" : "ESCALATE_TO_HUMAN";
        const reason = designStarted
          ? obs.reason
          : `${obs.reason} Design start is not evidenced (missing concrete design decision or first output).`;
        this.store.settleTurn({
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
        return this.buildEnvelopeFromRecords(
          this.requireSession(handoffId),
          this.requireLatestTurn(handoffId),
        );
      }

      if (obs.state === "refused" || obs.state === "failed") {
        this.store.settleTurn({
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
        return this.buildEnvelopeFromRecords(
          this.requireSession(handoffId),
          this.requireLatestTurn(handoffId),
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
        this.store.markTurnUncertain({
          handoffId,
          turnId,
          errorText: obs.reason,
          observed: observedPayload,
          directive,
          now: new Date().toISOString(),
        });
        return this.inspectHandoff({ handoffId, expectedTurnId: turnId });
      }

      if (Date.now() >= deadline) {
        const finalObs = await observeClaudeDesignTask(target, req, {
          observerWaitExpired: true,
          configPath: this.config.configFilePath,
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
        this.store.updateTurnObservation({
          handoffId,
          turnId,
          observed: observedPayload,
          directive,
          now: new Date().toISOString(),
        });
        return this.inspectHandoff({ handoffId, expectedTurnId: turnId });
      }

      await delay(Math.min(150, Math.max(10, deadline - Date.now())));
      obs = undefined;
    }
  }

  /** How long this turn's visible state has stayed the same, across attaches in this process. */
  private quietBrowserTurnMs(turnId: string, progress: string | undefined): number {
    if (progress === undefined) return 0;
    const now = Date.now();
    const seen = this.browserProgress.get(turnId);
    if (seen?.progress === progress) return now - seen.since;
    this.browserProgress.set(turnId, { progress, since: now });
    return 0;
  }

  /** Records a not-ready read of this turn's chat and decides what to do about it. */
  private browserRecoveryStep(turnId: string, health: Exclude<BrowserPageHealth, "ready">): BrowserRecoveryStep {
    const now = Date.now();
    const state = noteUnhealthy(this.browserRecovery.get(turnId) ?? noteHealthy(), now);
    this.browserRecovery.set(turnId, state);
    return decideBrowserRecovery(state, health, now, this.browserLimits);
  }

  /**
   * For a turn that authorized an update of an existing pull request, GitHub shows whether the
   * push already happened, whatever the chat shows. Checked at most once per interval unless forced.
   */
  private async browserPublication(session: SessionRecord, turn: TurnRecord, force: boolean): Promise<BrowserPublicationCheck | undefined> {
    const update = session.envelope.gitContext.updatePullRequest;
    if (turn.kind !== "authorize_publish" || !update || !session.expectedTreeSha) return undefined;
    const now = Date.now();
    const last = this.browserPublicationChecks.get(turn.turnId);
    if (last && (last.landed || (!force && now - last.at < this.browserLimits.publishCheckIntervalMs))) return last;
    const pr = await this.githubReconciler.reconcilePullRequestUpdate({
      repoId: session.repoId,
      url: update.url,
      expectedHeadSha: update.expectedHeadSha,
      publishedTreeSha: session.expectedTreeSha,
    });
    const check: BrowserPublicationCheck = { at: now, note: pr.note };
    if (pr.prState === "open_verified" && pr.headSha) {
      check.landed = { url: pr.prUrl, headSha: pr.headSha };
      this.store.recordPublicationLanded({ handoffId: session.handoffId, prUrl: pr.prUrl, now: new Date().toISOString() });
    } else if (pr.prState === "uncertain_in_flight" && pr.headSha && pr.headSha !== update.expectedHeadSha.toLowerCase()) {
      // The head moved, but not to the verified tree: someone else changed the pull request.
      check.foreign = pr.note;
    }
    this.browserPublicationChecks.set(turn.turnId, check);
    return check;
  }

  private async attachBrowserTurn(
    session: SessionRecord,
    turn: TurnRecord,
    target: BrowserTargetConfig,
    waitBudgetMs: number,
  ): Promise<HandoffResultEnvelopeV2> {
    const { handoffId } = session;
    const { turnId, idempotencyKey } = turn;
    const chat = this.browser(target);
    const limits = this.browserLimits;
    const deadline = Date.now() + waitBudgetMs;
    let submitted = turn.dispatchState !== "prepared";
    let accepted = turn.dispatchState === "dispatched" || Boolean(turn.runId);
    let needsDispatchRecord = turn.dispatchState !== "dispatched";
    let reply: string | undefined;
    let markedUncertain = false;
    /** Why this attach returns without a reply, when the bridge knows more than "still running". */
    let waiting: BrowserWaiting | undefined;
    /** Chrome DevTools MCP could not attach to Chrome. Nothing was observed, so the turn is unchanged. */
    let unattached: ChromeFailure | undefined;
    const recovery = {
      idleStallMs: target.recovery?.idleStallMs ?? 180_000,
      busyStallMs: target.recovery?.busyStallMs ?? 1_200_000,
      maxNudges: target.recovery?.maxNudges ?? 2,
    };
    const requestText = wrapBrowserPrompt(idempotencyKey, turn.promptText);
    const uncertain = (errorText: string) => {
      markedUncertain = true;
      this.store.markTurnUncertain({ handoffId, turnId, errorText, now: new Date().toISOString() });
    };
    /** Waits one poll interval inside the budget. False when the budget is spent. */
    const pause = async () => {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return false;
      await delay(Math.min(remaining, limits.pollMs));
      return true;
    };
    const claimRequest = () => {
      const claimed = this.store.claimDispatch(handoffId, turnId);
      submitted = true; // A competing attach may already have claimed the same turn.
      return claimed;
    };

    try {
      let transientIdlePolls = 0;
      for (;;) {
        // The chat must be ready before anything in it is read as progress or anything is typed.
        const view = await chat.observe(idempotencyKey);
        if (view.health !== "ready") {
          const step = this.browserRecoveryStep(turnId, view.health);
          if (step.kind === "give_up") {
            const state = this.browserRecovery.get(turnId)!;
            waiting = { condition: step.condition, health: view.health, reloads: state.reloads };
            break;
          }
          if (step.kind === "reload") {
            const outcome = await chat.reload();
            const state = noteReload(this.browserRecovery.get(turnId)!, outcome, Date.now());
            this.browserRecovery.set(turnId, state);
            waiting = { condition: view.health === "loading" ? "chat_loading" : "chat_disconnected", health: view.health, reloads: state.reloads };
            if (outcome === "offline") continue; // The next round reports browser_offline.
            if (!(await pause())) break;
            continue;
          }
          waiting = { condition: step.condition, health: view.health, reloads: this.browserRecovery.get(turnId)!.reloads };
          if (!(await pause())) break;
          continue;
        }
        if (this.browserRecovery.get(turnId)?.unhealthySince !== undefined) {
          // Time spent loading or disconnected is not Robo being quiet: the stall clock starts over.
          this.browserProgress.delete(turnId);
        }
        this.browserRecovery.set(turnId, noteHealthy());
        waiting = undefined;

        if (!submitted) {
          const outcome = await this.browserSend(() => chat.send(requestText, claimRequest));
          if (outcome === "typed") waiting = { condition: "request_typed_unsent", health: "ready", reloads: 0 };
          if (outcome !== "sent" && !(await pause())) break;
          continue;
        }

        const receipt = inspectBrowserTurn(view.transcript!, idempotencyKey, accepted);
        if (needsDispatchRecord && (receipt.state === "running" || receipt.state === "completed" || receipt.state === "failed")) {
          this.store.recordDispatched({
            handoffId, turnId, remoteSessionKey: `browser:${target.sessionUrl}`,
            remoteSessionUrl: target.sessionUrl, runId: `browser:${idempotencyKey}`, now: new Date().toISOString(),
          });
          accepted = true;
          needsDispatchRecord = false;
          this.browserUnsentSince.delete(turnId);
        }
        if (receipt.state === "completed") {
          this.forgetBrowserTurn(turnId);
          reply = receipt.text;
          break;
        }

        // Claimed, yet not in the transcript: either the request still waits in the composer, or it is in flight.
        if (receipt.state === "absent") {
          if (view.draft === "request") {
            waiting = { condition: "request_typed_unsent", health: "ready", reloads: 0 };
            if (!view.busy) {
              if (this.store.browserResendClaimed(turnId)) {
                uncertain("The bridge already pressed send once for this request, yet it is still in the composer and not in the transcript. Open the chat, press send yourself if the request is still unsent, then attach again.");
                break;
              }
              const outcome = await this.browserSend(() =>
                chat.submitTyped(requestText, () => this.store.claimBrowserResend(handoffId, turnId)));
              if (outcome === "sent") continue;
              if (outcome === "unclaimed") {
                uncertain("The request is still in the composer, and the bridge may not send it again. Open the chat, press send yourself if it is still unsent, then attach again.");
                break;
              }
            }
            if (!(await pause())) break;
            continue;
          }
          const since = this.browserUnsentSince.get(turnId) ?? Date.now();
          this.browserUnsentSince.set(turnId, since);
          if (Date.now() - since >= limits.unsentConfirmMs) {
            uncertain("The request was claimed for sending, but the chat shows it neither in the composer nor in the transcript. Open the chat: if it is not there or queued, abort this handoff locally and start again.");
            break;
          }
          if (!(await pause())) break;
          continue;
        }
        this.browserUnsentSince.delete(turnId);

        const quietMs = this.quietBrowserTurnMs(turnId, receipt.progress);
        const idleStalled = receipt.state === "running" && receipt.idleWithoutAnswer && quietMs >= recovery.idleStallMs;
        if (accepted && (receipt.state === "failed" || idleStalled)) {
          const nudges = Math.max(receipt.nudges ?? 0, this.browserNudgesSent.get(turnId) ?? 0);
          // A nudge can make Robo act again, so GitHub decides first whether a push already happened.
          const publication = await this.browserPublication(session, turn, true);
          if (publication?.foreign) {
            uncertain(`${publication.foreign} The bridge does not nudge Robo while the pull request has a head it did not authorize. Inspect the pull request and the chat, then attach again.`);
            break;
          }
          if (nudges >= recovery.maxNudges) {
            const landed = publication?.landed
              ? `The publication landed (${publication.landed.url} is at ${publication.landed.headSha} with the verified tree); only Robo's final reply, such as the pull request description edit, is missing. `
              : "";
            uncertain(landed + (receipt.state === "failed"
              ? `Robo's reply could not be completed${nudges ? ` after ${nudges} bridge nudge(s)` : ""}. Open the chat, check what already happened, press Try again if it fits, then attach again without resending.`
              : `Robo has been idle without answering for ${Math.round(quietMs / 60_000)} min${nudges ? ` after ${nudges} bridge nudge(s)` : ""}. Open the chat, then attach again without resending.`));
            break;
          }
          // A nudge this process typed but could not send is finished, not counted again.
          const typedBefore = this.browserNudgeTyped.has(turnId);
          const outcome = await this.browserSend(() => chat.send(wrapBrowserNudge(idempotencyKey, publication?.landed), () => {
            if (!typedBefore) this.browserNudgesSent.set(turnId, nudges + 1);
            return true;
          }));
          if (outcome === "typed") this.browserNudgeTyped.add(turnId);
          if (outcome === "sent") {
            this.browserNudgeTyped.delete(turnId);
            this.browserProgress.delete(turnId);
          }
          transientIdlePolls = 0;
          if (outcome !== "sent" && !(await pause())) break;
          continue;
        }
        if (receipt.state === "running" && !receipt.idleWithoutAnswer && quietMs >= recovery.busyStallMs) {
          uncertain(`Robo has shown as working for ${Math.round(quietMs / 60_000)} min with no visible progress. A sub-session may be stuck: open the chat and its sub-sessions, press Try again on any reply that could not be completed, then attach again without resending.`);
          break;
        }
        if (receipt.state === "running" || receipt.state === "pending") {
          transientIdlePolls = 0;
        }
        if (receipt.state === "uncertain") {
          if (receipt.transientIdle && waitBudgetMs > 0 && transientIdlePolls < 2) {
            const remainingForConfirm = deadline - Date.now();
            if (remainingForConfirm <= 0) {
              if (accepted) break;
            } else {
              transientIdlePolls += 1;
              await delay(Math.min(remainingForConfirm, limits.pollMs));
              continue;
            }
          }
          uncertain("The visible chat cannot tie a finished answer to this exact turn. Inspect the existing chat and attach again.");
          break;
        }
        if (!(await pause())) {
          if (receipt.state === "pending") {
            uncertain("The sent turn is not yet confirmed in the configured chat. Reopen it and attach without resending.");
          }
          break;
        }
      }
    } catch (error) {
      if (!(error instanceof BridgeError)) throw error;
      // Typing failed before anything reached the composer: the claim is undone, so the turn stays prepared.
      if (error instanceof BrowserUnattachedBeforeTyping && this.store.releaseUnsentClaim(handoffId, turnId)) {
        submitted = false;
      }
      if (!submitted) {
        const attachAgain = isBrowserConnectFailure(error)
          ? `Nothing was typed and the turn is still prepared: attach to ${handoffId} again once Chrome is attached, and the request is sent once then.`
          : `When the chat is ready, attach to ${handoffId}.`;
        throw new BridgeError(error.code, error.message, error.remediation ? `${error.remediation} ${attachAgain}` : attachAgain);
      }
      // A failed attach to Chrome read no page. It is not evidence about the turn, so its state stays as it is.
      if (isBrowserConnectFailure(error)) unattached = error;
      else uncertain(error.remediation ? `${error.message} ${error.remediation}` : error.message);
    }
    if (reply) return this.finalizeSettledTurn({ session, turn, terminalReplyText: reply });
    const latest = this.requireLatestTurn(handoffId);
    const current = this.requireSession(handoffId);
    if (current.lifecycleStatus !== "running" && current.lifecycleStatus !== "uncertain") {
      return this.buildEnvelopeFromRecords(current, latest);
    }
    let publication: BrowserPublicationCheck | undefined;
    try {
      publication = await this.browserPublication(session, turn, false);
    } catch {
      // GitHub is only extra evidence here. The chat state stands on its own.
    }
    return this.buildRunningOrUncertainResult(current, latest,
      this.browserDirective(waiting, markedUncertain, publication?.landed, unattached));
  }

  /** Runs one send. A chat that stopped being ready before anything was claimed is read again. */
  private async browserSend(send: () => Promise<SendOutcome>): Promise<SendOutcome | "not_ready"> {
    try {
      return await send();
    } catch (error) {
      if (error instanceof BrowserNotReady) return "not_ready";
      throw error;
    }
  }

  private forgetBrowserTurn(turnId: string): void {
    this.browserProgress.delete(turnId);
    this.browserNudgesSent.delete(turnId);
    this.browserNudgeTyped.delete(turnId);
    this.browserRecovery.delete(turnId);
    this.browserUnsentSince.delete(turnId);
    this.browserPublicationChecks.delete(turnId);
  }

  /** Turns what this attach learned about the browser into the directive the caller acts on. */
  private browserDirective(
    waiting: BrowserWaiting | undefined,
    markedUncertain: boolean,
    landed: { url: string; headSha: string } | undefined,
    unattached?: ChromeFailure,
  ): DirectiveOverride | undefined {
    const published = landed
      ? `The publication landed: ${landed.url} is at ${landed.headSha} with the verified tree, so do not authorize another publish. `
      : "";
    if (unattached) {
      return { action: "POLL_ATTACH", condition: "browser_not_attached",
        reason: `${published}${unattached.message} ${unattached.remediation ?? ""} No page was read, so the bridge left the turn as it was. ` +
          "Call bridge_handoff_attach again (allow Chrome's remote debugging prompt if it shows); nothing is resent and no nudge is typed." };
    }
    if (waiting?.condition === "browser_offline" || waiting?.condition === "chat_unreachable") {
      return { action: "RESTORE_BROWSER", condition: waiting.condition,
        reason: published + browserRestoreStep(waiting.condition, waiting.health, waiting.reloads) };
    }
    // A reason recorded in this attach needs a person; the conditions below never override it.
    if (markedUncertain) return undefined;
    if (waiting?.condition === "chat_loading" || waiting?.condition === "chat_disconnected") {
      const what = waiting.condition === "chat_loading" ? "is still loading" : "is reconnecting to its Gateway (it shows a saved conversation)";
      return { action: "POLL_ATTACH", condition: waiting.condition,
        reason: `${published}The chat ${what}. The bridge treats this as not yet observed, not as Robo stopping` +
          (waiting.reloads ? `, and reloaded the tab ${waiting.reloads} time(s)` : "") +
          `. Call bridge_handoff_attach again; nothing is resent and no nudge is typed while the chat is not ready.` };
    }
    if (waiting?.condition === "request_typed_unsent") {
      return { action: "POLL_ATTACH", condition: "request_typed_unsent",
        reason: `${published}The request is typed in the chat but not sent yet, because the chat could not send it. The bridge presses send once, as soon as the chat is ready and idle. Call bridge_handoff_attach again.` };
    }
    if (landed) {
      return { action: "POLL_ATTACH", condition: "published_reply_pending",
        reason: `${published}Robo's turn is still open, for example for the pull request description edit. Call bridge_handoff_attach again.` };
    }
    return undefined;
  }

  private async attachA2ATurn(
    session: SessionRecord,
    turn: TurnRecord,
    target: A2ATargetConfig,
    waitBudgetMs: number,
  ): Promise<HandoffResultEnvelopeV2> {
    const client = this.a2a(target);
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
          this.store.markTurnUncertain({
            handoffId: session.handoffId,
            turnId: turn.turnId,
            errorText:
              "Cannot confirm A2A submission receipt after interrupted dispatch. Inspect the remote A2A agent before continuing.",
            now: new Date().toISOString(),
          });
          return this.buildRunningOrUncertainResult(
            this.requireSession(session.handoffId),
            this.requireLatestTurn(session.handoffId),
          );
        }
        this.store.recordDispatched({
          handoffId: session.handoffId,
          turnId: turn.turnId,
          remoteSessionKey,
          remoteSessionId: initialObs.contextId ?? session.remoteSessionId,
          remoteSessionUrl,
          runId: initialObs.taskId,
          now: new Date().toISOString(),
        });
      } else {
        await client.discoverAgentCard();
        if (!this.store.claimDispatch(session.handoffId, turn.turnId)) {
          return this.buildRunningOrUncertainResult(
            this.requireSession(session.handoffId),
            this.requireLatestTurn(session.handoffId),
          );
        }
        try {
          initialObs = await client.sendMessage({
            messageId: turn.idempotencyKey,
            promptText: turn.promptText,
            contextId: session.remoteSessionId,
            handoffId: session.handoffId,
          });
        } catch (err) {
          if (!(err instanceof BridgeError)) throw err;
          this.store.markTurnUncertain({
            handoffId: session.handoffId,
            turnId: turn.turnId,
            errorText: err.message,
            now: new Date().toISOString(),
          });
          if (err.code === "AUTH_LOGIN_REQUIRED") throw err;
          return this.buildRunningOrUncertainResult(
            this.requireSession(session.handoffId),
            this.requireLatestTurn(session.handoffId),
          );
        }

        if (initialObs.kind === "message") {
          this.store.recordDispatched({
            handoffId: session.handoffId,
            turnId: turn.turnId,
            remoteSessionKey,
            remoteSessionId: initialObs.contextId ?? session.remoteSessionId,
            remoteSessionUrl,
            runId: `a2a-msg:${initialObs.messageId}`,
            now: new Date().toISOString(),
          });
          return await this.finalizeSettledTurn({
            session: this.requireSession(session.handoffId),
            turn: this.requireLatestTurn(session.handoffId),
            terminalReplyText: initialObs.replyText,
          });
        }

        this.store.recordDispatched({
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

    let activeSession = this.requireSession(session.handoffId);
    const activeTurn = this.requireLatestTurn(session.handoffId);
    if (!activeTurn.runId) {
      return this.buildRunningOrUncertainResult(activeSession, activeTurn);
    }

    let pendingObs: A2ATurnObservation | { kind: "not_found" } | undefined = initialObs;
    for (;;) {
      const obs = pendingObs ?? (await client.getTask(activeTurn.runId));
      pendingObs = undefined;

      if (obs.kind === "not_found") {
        this.store.markTurnUncertain({
          handoffId: activeSession.handoffId,
          turnId: activeTurn.turnId,
          errorText: `Remote A2A agent has no task record for "${activeTurn.runId}".`,
          now: new Date().toISOString(),
        });
        return this.buildRunningOrUncertainResult(
          this.requireSession(activeSession.handoffId),
          this.requireLatestTurn(activeSession.handoffId),
        );
      }

      if (obs.kind === "message") {
        return await this.finalizeSettledTurn({
          session: activeSession,
          turn: activeTurn,
          terminalReplyText: obs.replyText,
        });
      }

      if (obs.contextId && !activeSession.remoteSessionId) {
        this.store.bindRemoteSessionId(activeSession.handoffId, obs.contextId, new Date().toISOString());
        activeSession = this.requireSession(activeSession.handoffId);
      }

      if (obs.state === "completed") {
        return await this.finalizeSettledTurn({
          session: activeSession,
          turn: activeTurn,
          terminalReplyText: obs.replyText,
        });
      }
      if (obs.state === "input_required") {
        return await this.finalizeSettledTurn({
          session: activeSession,
          turn: activeTurn,
          terminalReplyText:
            obs.replyText || "Remote A2A agent requested additional input (TASK_STATE_INPUT_REQUIRED).",
          a2aInputRequired: true,
        });
      }
      if (obs.state === "failed" || obs.state === "auth_required") {
        return await this.finalizeSettledTurn({
          session: activeSession,
          turn: activeTurn,
          runFailedError: obs.errorMessage ?? "Remote A2A task failed.",
        });
      }
      if (obs.state === "canceled") {
        this.store.markAborted(
          activeSession.handoffId,
          activeTurn.turnId,
          "Remote A2A task was canceled.",
          new Date().toISOString(),
          activeTurn.dispatchState,
        );
        return this.buildEnvelopeFromRecords(
          this.requireSession(activeSession.handoffId),
          this.requireLatestTurn(activeSession.handoffId),
        );
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        return this.buildRunningOrUncertainResult(activeSession, activeTurn);
      }
      await delay(Math.min(400, remaining));
    }
  }

  private async attachCodexTurn(
    session: SessionRecord,
    turn: TurnRecord,
    target: CodexTargetConfig,
    waitBudgetMs: number,
  ): Promise<HandoffResultEnvelopeV2> {
    const client = this.codex(target);
    const deadline = Date.now() + waitBudgetMs;
    const cwd = this.resolveExecutionCwd(session, target.cwd);
    const remoteSessionKey = session.remoteSessionKey ?? this.buildRemoteSessionKey(target, session.handoffId);

    if (!turn.runId) {
      if (turn.dispatchState !== "prepared") {
        if (!session.remoteSessionId) {
          this.store.markTurnUncertain({
            handoffId: session.handoffId,
            turnId: turn.turnId,
            errorText: "Codex handoff was interrupted before a thread ID was recorded.",
            now: new Date().toISOString(),
          });
          return this.buildRunningOrUncertainResult(
            this.requireSession(session.handoffId),
            this.requireLatestTurn(session.handoffId),
          );
        }
        const found = await client.findTurnByClientMessageId({
          threadId: session.remoteSessionId,
          clientUserMessageId: turn.idempotencyKey,
          cwd,
        });
        if (!found) {
          this.store.markTurnUncertain({
            handoffId: session.handoffId,
            turnId: turn.turnId,
            errorText: "Codex thread has no matching turn for this submission's clientUserMessageId.",
            now: new Date().toISOString(),
          });
          return this.buildRunningOrUncertainResult(
            this.requireSession(session.handoffId),
            this.requireLatestTurn(session.handoffId),
          );
        }
        this.store.recordDispatched({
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
          this.store.bindRemoteSessionId(session.handoffId, threadId, new Date().toISOString());
        }
        if (!this.store.claimDispatch(session.handoffId, turn.turnId)) {
          return this.buildRunningOrUncertainResult(
            this.requireSession(session.handoffId),
            this.requireLatestTurn(session.handoffId),
          );
        }
        try {
          const started = await client.startTurn({
            threadId,
            clientUserMessageId: turn.idempotencyKey,
            promptText: turn.promptText,
            cwd,
          });
          this.store.recordDispatched({
            handoffId: session.handoffId,
            turnId: turn.turnId,
            remoteSessionKey,
            remoteSessionId: threadId,
            runId: started.turnId,
            now: new Date().toISOString(),
          });
        } catch (err) {
          if (!(err instanceof BridgeError)) throw err;
          this.store.markTurnUncertain({
            handoffId: session.handoffId,
            turnId: turn.turnId,
            errorText: err.message,
            now: new Date().toISOString(),
          });
          if (err.code === "AUTH_LOGIN_REQUIRED") throw err;
          return this.buildRunningOrUncertainResult(
            this.requireSession(session.handoffId),
            this.requireLatestTurn(session.handoffId),
          );
        }
      }
    }

    const activeSession = this.requireSession(session.handoffId);
    const activeTurn = this.requireLatestTurn(session.handoffId);
    if (!activeTurn.runId || !activeSession.remoteSessionId) {
      return this.buildRunningOrUncertainResult(activeSession, activeTurn);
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
        return await this.finalizeSettledTurn({
          session: activeSession,
          turn: activeTurn,
          terminalReplyText: obs.replyText,
        });
      }
      if (obs.state === "failed") {
        return await this.finalizeSettledTurn({
          session: activeSession,
          turn: activeTurn,
          runFailedError: obs.errorMessage,
        });
      }
      if (obs.state === "interrupted") {
        this.store.markAborted(
          activeSession.handoffId,
          activeTurn.turnId,
          "Codex turn was interrupted.",
          new Date().toISOString(),
          activeTurn.dispatchState,
        );
        return this.buildEnvelopeFromRecords(
          this.requireSession(activeSession.handoffId),
          this.requireLatestTurn(activeSession.handoffId),
        );
      }
      if (obs.state === "not_found") {
        this.store.markTurnUncertain({
          handoffId: activeSession.handoffId,
          turnId: activeTurn.turnId,
          errorText: "Codex app-server no longer has a record of this turn ID.",
          now: new Date().toISOString(),
        });
        return this.buildRunningOrUncertainResult(
          this.requireSession(activeSession.handoffId),
          this.requireLatestTurn(activeSession.handoffId),
        );
      }
    } while (Date.now() < deadline);

    return this.buildRunningOrUncertainResult(activeSession, activeTurn);
  }

  private async attachAcpTurn(
    session: SessionRecord,
    turn: TurnRecord,
    target: AcpTargetConfig,
    waitBudgetMs: number,
  ): Promise<HandoffResultEnvelopeV2> {
    const client = this.acp(target);
    const deadline = Date.now() + waitBudgetMs;
    const cwd = this.resolveExecutionCwd(session, target.cwd);
    const remoteSessionKey = session.remoteSessionKey ?? this.buildRemoteSessionKey(target, session.handoffId);

    if (!turn.runId) {
      if (turn.dispatchState !== "prepared") {
        this.store.markTurnUncertain({
          handoffId: session.handoffId,
          turnId: turn.turnId,
          errorText:
            "ACP stdio turn was interrupted before dispatch completion; refusing automatic replay to prevent duplicate execution.",
          now: new Date().toISOString(),
        });
        return this.buildRunningOrUncertainResult(
          this.requireSession(session.handoffId),
          this.requireLatestTurn(session.handoffId),
        );
      }

      const sessionId = await client.ensureSession({ sessionId: session.remoteSessionId, cwd });
      if (!session.remoteSessionId) {
        this.store.bindRemoteSessionId(session.handoffId, sessionId, new Date().toISOString());
      }
      if (!this.store.claimDispatch(session.handoffId, turn.turnId)) {
        return this.buildRunningOrUncertainResult(
          this.requireSession(session.handoffId),
          this.requireLatestTurn(session.handoffId),
        );
      }
      const runId = `acp:${turn.idempotencyKey}`;
      await client.startPrompt({
        sessionId,
        runId,
        promptText: turn.promptText,
        cwd,
      });
      this.store.recordDispatched({
        handoffId: session.handoffId,
        turnId: turn.turnId,
        remoteSessionKey,
        remoteSessionId: sessionId,
        runId,
        now: new Date().toISOString(),
      });
    }

    const activeSession = this.requireSession(session.handoffId);
    const activeTurn = this.requireLatestTurn(session.handoffId);
    if (!activeTurn.runId) {
      return this.buildRunningOrUncertainResult(activeSession, activeTurn);
    }

    do {
      const remaining = deadline - Date.now();
      const sliceMs = waitBudgetMs === 0 ? 50 : Math.max(50, Math.min(25_000, remaining));
      const obs = await client.waitPromptSlice(activeTurn.runId, sliceMs);
      if (obs.state === "completed") {
        return await this.finalizeSettledTurn({
          session: activeSession,
          turn: activeTurn,
          terminalReplyText: obs.replyText,
        });
      }
      if (obs.state === "failed") {
        return await this.finalizeSettledTurn({
          session: activeSession,
          turn: activeTurn,
          runFailedError: obs.errorMessage,
        });
      }
      if (obs.state === "cancelled") {
        this.store.markAborted(
          activeSession.handoffId,
          activeTurn.turnId,
          "ACP prompt was cancelled.",
          new Date().toISOString(),
          activeTurn.dispatchState,
        );
        return this.buildEnvelopeFromRecords(
          this.requireSession(activeSession.handoffId),
          this.requireLatestTurn(activeSession.handoffId),
        );
      }
      if (obs.state === "not_found") {
        this.store.markTurnUncertain({
          handoffId: activeSession.handoffId,
          turnId: activeTurn.turnId,
          errorText: "ACP client restarted while prompt was active; inspect local repository state before continuing.",
          now: new Date().toISOString(),
        });
        return this.buildRunningOrUncertainResult(
          this.requireSession(activeSession.handoffId),
          this.requireLatestTurn(activeSession.handoffId),
        );
      }
    } while (Date.now() < deadline);

    return this.buildRunningOrUncertainResult(activeSession, activeTurn);
  }

  async continueHandoff(params: {
    handoffId: string;
    intent: "counter_evidence_or_followup" | "authorize_publish";
    message: string;
    retryOfPublishTurnNumber?: number;
    updatedLocalRepoPath?: string;
    updatedSourceCommitSha?: string;
    updatedSourceRemoteRef?: string;
    updatedExpectedTreeSha?: string;
    evidenceRefs?: Array<{ claim: string; sourceRef: string }>;
    waitBudgetMs?: number;
  }): Promise<HandoffResultEnvelopeV2> {
    if (this.inFlightMutations.has(params.handoffId)) {
      throw new BridgeError(
        "BUSY_ACTIVE_TURN",
        `Handoff "${params.handoffId}" already has an operation in flight.`,
      );
    }

    this.inFlightMutations.add(params.handoffId);
    try {
      const session = this.requireSession(params.handoffId);
      const target = this.targetForSession(session);
      const latestTurn = this.requireLatestTurn(params.handoffId);

      if (
        session.lifecycleStatus === "running" ||
        session.lifecycleStatus === "uncertain" ||
        latestTurn.dispatchState === "dispatch_pending" ||
        latestTurn.dispatchState === "dispatched" ||
        latestTurn.dispatchState === "uncertain"
      ) {
        throw new BridgeError(
          "BUSY_ACTIVE_TURN",
          `Handoff "${params.handoffId}" has an active or uncertain turn (${latestTurn.dispatchState}). Call bridge_handoff_attach first to reconcile before sending another turn.`,
        );
      }

      if (session.lifecycleStatus === "aborted") {
        throw new BridgeError(
          "INVALID_CONTRACT_CONFLICT",
          `Handoff "${params.handoffId}" was aborted and cannot be continued.`,
        );
      }

      if (target.transport === "desktop") {
        throw new BridgeError(
          "INVALID_CONTRACT_CONFLICT",
          "An existing Claude design handoff is bound to one native turn. Start a new handoff for a new request.",
        );
      }

      if (!session.remoteSessionKey) {
        throw new BridgeError(
          "TARGET_UNAVAILABLE",
          `Handoff "${params.handoffId}" has no bound remoteSessionKey.`,
        );
      }

      const nextTurnNumber = latestTurn.turnNumber + 1;
      let promptText: string;
      let authorizedHead: { ref: string; sha: string; treeSha: string } | undefined;

      if (params.retryOfPublishTurnNumber !== undefined && params.intent !== "authorize_publish") {
        throw new BridgeError("INVALID_INPUT", "retryOfPublishTurnNumber requires authorize_publish.");
      }

      if (params.intent === "authorize_publish") {
        if (session.publisherOwner !== "remote_gated") {
          throw new BridgeError(
            "PUBLISH_GATE_BLOCKED",
            `Cannot authorize remote publish because publisherOwner is "${session.publisherOwner}" (expected "remote_gated").`,
          );
        }

        if (
          params.updatedLocalRepoPath ||
          params.updatedSourceCommitSha ||
          params.updatedSourceRemoteRef ||
          params.updatedExpectedTreeSha
        ) {
          throw new BridgeError("INVALID_CONTRACT_CONFLICT", "Submit changed Git coordinates for verification in a separate follow-up before authorizing publication.");
        }
        const before = this.store.getPublicationLedger(params.handoffId);
        const candidateRef = before.headRef ?? latestTurn.reported?.candidateRef ?? session.sourceRemoteRef;
        if (!candidateRef) {
          throw new BridgeError("CONTRACT_VIOLATION", "A reachable candidate ref is required before publication.");
        }
        const observed = await this.observeCandidate(session, candidateRef, latestTurn.reported, {
          requireWorktreeCandidate: latestTurn.observed?.candidateSource === "local_worktree",
        });
        if (latestTurn.observed?.candidateSource === "local_worktree" && !observed.reachableRefVerified) {
          throw new BridgeError("CONTRACT_VIOLATION", observed.verificationNotes?.[0] ?? "Cannot verify the selected worktree candidate.");
        }
        const update = session.envelope.gitContext.updatePullRequest;
        if (observed.reconciledPrState === "open_verified") {
          throw new BridgeError(
            "PUBLISH_GATE_BLOCKED",
            update
              ? `Pull request ${update.url} already has the verified tree. Refusing duplicate publish.`
              : `Pull request is already verified open (${observed.reconciledPrUrl ?? "recorded"}). Refusing duplicate publish.`,
          );
        }
        if (update && observed.reconciledPrState === "uncertain_in_flight") {
          throw new BridgeError(
            "RECONCILIATION_UNCERTAIN",
            `Cannot confirm that ${update.url} is still at ${update.expectedHeadSha}: ${observed.verificationNotes?.at(-1) ?? "unknown state"} Inspect it before authorizing again.`,
          );
        }
        if (observed.reconciledPrState === "uncertain_in_flight" || (before.attempted && !update)) {
          throw new BridgeError(
            "RECONCILIATION_UNCERTAIN",
            "A previous remote publish attempt is still uncertain_in_flight. Reconcile PR state first before issuing another publish authorization.",
          );
        }

        if (
          latestTurn.directive?.action !== "AUTHORIZE_REMOTE_PUBLISH" ||
          !session.verifiedPublishHeadSha || !observed.observedTreeSha ||
          session.verifiedPublishHeadSha !== this.verifiedHead(session, observed)
        ) {
          throw new BridgeError(
            "CONTRACT_VIOLATION",
            "Stage-2 managed publish is blocked: candidate commit has not passed checkout-free Git Tree-SHA and lockedPaths verification.",
          );
        }

        promptText = compileAuthorizePublishPrompt({
          handoffId: params.handoffId,
          turnNumber: nextTurnNumber,
          verifiedHeadSha: session.verifiedPublishHeadSha,
          verifiedTreeSha: observed.observedTreeSha,
          candidateRef,
          operatorNote: params.message,
          ...(update ? { updatePullRequest: update } : {}),
        });
        authorizedHead = { ref: candidateRef, sha: session.verifiedPublishHeadSha, treeSha: observed.observedTreeSha };
      } else {
        if (params.updatedLocalRepoPath) {
          await this.gitVerifier.assertLocalRepository(params.updatedLocalRepoPath);
        }
        if (params.updatedExpectedTreeSha && !params.updatedSourceCommitSha) {
          throw new BridgeError("INVALID_CONTRACT_CONFLICT", "A new expected tree requires its pinned source commit.");
        }
        if (params.updatedSourceCommitSha && (session.expectedTreeSha || params.updatedExpectedTreeSha)) {
          const effectiveSource = {
            localRepoPath: params.updatedLocalRepoPath ?? session.localRepoPath,
            remoteUrlOrPath: session.remoteUrlOrPath,
            pinnedBaseCommitSha: session.pinnedBaseCommitSha,
          };
          const tree = await this.resolveSourceTree(effectiveSource, params.updatedSourceCommitSha);
          if (params.updatedExpectedTreeSha && tree !== params.updatedExpectedTreeSha.toLowerCase()) {
            throw new BridgeError("INVALID_CONTRACT_CONFLICT", "The submitted tree does not match the new pinned source commit.");
          }
          params = { ...params, updatedExpectedTreeSha: tree };
        }
        promptText = compileFollowupPrompt({
          handoffId: params.handoffId,
          turnNumber: nextTurnNumber,
          message: params.message,
          updatedSourceCommitSha: params.updatedSourceCommitSha?.toLowerCase(),
          updatedSourceRemoteRef: params.updatedSourceRemoteRef,
          updatedExpectedTreeSha: params.updatedExpectedTreeSha?.toLowerCase(),
          evidenceRefs: params.evidenceRefs,
        });
      }

      const turnId = `turn_${randomUUID()}`;
      const idempotencyKey = `idem_${randomUUID()}`;
      const now = new Date().toISOString();

      // Write-ahead followup intent BEFORE network dispatch.
      this.store.createFollowupIntent({
        handoffId: params.handoffId,
        turnId,
        turnNumber: nextTurnNumber,
        kind: params.intent === "authorize_publish" ? "authorize_publish" : "continue",
        idempotencyKey,
        promptText,
        updatedLocalRepoPath: params.updatedLocalRepoPath,
        updatedSourceCommitSha: params.updatedSourceCommitSha?.toLowerCase(),
        updatedSourceRemoteRef: params.updatedSourceRemoteRef,
        updatedExpectedTreeSha: params.updatedExpectedTreeSha?.toLowerCase(),
        markPublishInFlight: !!authorizedHead,
        authorizedHead,
        retryOfPublishTurnNumber: params.retryOfPublishTurnNumber,
        evidenceRefs: params.evidenceRefs,
        now,
      });
    } finally {
      this.inFlightMutations.delete(params.handoffId);
    }

    return await this.attachHandoff({
      handoffId: params.handoffId,
      waitBudgetMs: params.waitBudgetMs,
    });
  }

  private verifiedHead(session: SessionRecord, observed: ObservedResult): string | undefined {
    return observed.reachableRefVerified && observed.baseIsAncestor === true &&
      observed.lockedPathsClean === true && (!session.expectedTreeSha || observed.treeMatchesExpected === true)
      ? observed.observedHeadSha : undefined;
  }

  private async observeCandidate(
    session: SessionRecord,
    candidateRef?: string,
    reported?: ReportedResult,
    options: { remoteSource?: string; requireWorktreeCandidate?: boolean; preferPullRequestHead?: boolean } = {},
  ): Promise<ObservedResult> {
    const reportedPrUrl = reported?.prUrl;
    const remoteSource = options.remoteSource ?? session.remoteUrlOrPath ?? session.localRepoPath;
    const preferPullRequestHead = options.preferPullRequestHead ?? true;
    const ledger = this.store.getPublicationLedger(session.handoffId);
    let git: ObservedResult = { reachableRefVerified: false, reconciledPrState: "none" };
    if (candidateRef && remoteSource) {
      // A target may report owner/repo:<ref>. A ref in another repository is fetched from GitHub.
      const location = parseCandidateRef(candidateRef, session.repoId);
      const worktree = this.resolveExecutionCwd(session);
      const worktreeCandidate = worktree && !options.remoteSource && !candidateRef.includes(":") &&
        session.publisherOwner === "remote_gated" && !session.envelope.requestedCapabilities.allowBranchPush &&
        reported?.candidateCommitSha && candidateRef === (reported.candidateRef ?? reported.candidateCommitSha)
        ? { path: worktree, commitSha: reported.candidateCommitSha, required: options.requireWorktreeCandidate === true }
        : undefined;
      const prUrl = reportedPrUrl ?? ledger.prUrl;
      const prHead = location && prUrl && preferPullRequestHead && !worktreeCandidate?.required
        ? await this.candidatePullRequestHead(session, location, prUrl)
        : undefined;
      git = location
        ? await this.verifyCandidateLocation(session, remoteSource, location, prHead, worktreeCandidate)
        : { ...git, verificationNotes: [`Refusing candidateRef "${candidateRef}": expected a plain Git ref or owner/repo:<ref>.`] };
    }
    if (git.verificationError) throw new BridgeError("GIT_VERIFICATION_FAILED", git.verificationError);
    if (session.publisherOwner === "none" && !reportedPrUrl && !ledger.attempted && !ledger.prUrl) return git;

    const update = session.envelope.gitContext.updatePullRequest;
    if (update && session.expectedTreeSha) {
      // The pull request exists by contract. Only its head says whether this handoff's update landed.
      const pr = await this.githubReconciler.reconcilePullRequestUpdate({
        repoId: session.repoId,
        url: update.url,
        expectedHeadSha: update.expectedHeadSha,
        publishedTreeSha: session.expectedTreeSha,
      });
      const foreign = reportedPrUrl && reportedPrUrl !== update.url
        ? `The target reported another pull request (${reportedPrUrl}) than the one this handoff updates.` : undefined;
      return {
        ...git,
        reconciledPrState: foreign ? "uncertain_in_flight" : pr.prState,
        reconciledPrUrl: pr.prUrl,
        verificationError: pr.verificationError,
        verificationNotes: [...(git.verificationNotes ?? []), pr.note, ...(foreign ? [foreign] : [])],
      };
    }

    const pr = await this.githubReconciler.reconcilePullRequest({
      repoId: session.repoId,
      handoffId: session.handoffId,
      headRef: ledger.attempted ? ledger.headRef : candidateRef,
      headSha: ledger.attempted ? ledger.headSha : git.observedHeadSha,
      priorState: ledger.attempted || ledger.prUrl ? ledger.prState : "none",
      priorUrl: ledger.prUrl,
      reportedPrUrl,
    });
    return { ...git, reconciledPrState: pr.prState, reconciledPrUrl: pr.prUrl, verificationError: pr.verificationError };
  }

  /**
   * The pull request whose head is the candidate ref, when GitHub confirms it: its head branch is
   * the candidate branch (or the candidate is its `refs/pull/<n>/head`), in the same repository.
   */
  private async candidatePullRequestHead(
    session: SessionRecord,
    location: CandidateRefLocation,
    prUrl: string,
  ): Promise<PullRequestHead | undefined> {
    const head = await this.githubReconciler.pullRequestHead({ repoId: session.repoId, url: prUrl });
    if (!head) return undefined;
    const sameRef = location.ref === `refs/pull/${head.number}/head` ||
      location.ref.replace(/^refs\/heads\//, "") === head.headRefName;
    const sameRepository = !location.repository ||
      head.headRepository?.toLowerCase() === location.repository.toLowerCase();
    return sameRef && sameRepository ? head : undefined;
  }

  /**
   * Verifies a candidate ref. When it is a pull request's head, the pull request head is what was
   * published, so it wins over the configured source: the configured source is used only when it
   * serves exactly that head commit, and otherwise `refs/pull/<n>/head` is fetched from the pull
   * request's repository. A fork that never received the branch, or holds an older copy of it,
   * then no longer hides a published head.
   */
  private async verifyCandidateLocation(
    session: SessionRecord,
    remoteSource: string,
    location: CandidateRefLocation,
    prHead: PullRequestHead | undefined,
    worktreeCandidate?: { path: string; commitSha: string; required: boolean },
  ): Promise<ObservedResult> {
    const verify = (
      candidateRef: string,
      candidateRemoteUrlOrPath?: string,
      candidateWorktree?: { path: string; commitSha: string; required: boolean },
    ) => this.gitVerifier.verifyCandidate({
      remoteUrlOrPath: remoteSource,
      ...(candidateRemoteUrlOrPath ? { candidateRemoteUrlOrPath } : {}),
      localRepoPath: session.localRepoPath,
      ...(candidateWorktree ? { worktreeCandidate: candidateWorktree } : {}),
      candidateRef,
      pinnedBaseCommitSha: session.pinnedBaseCommitSha,
      pinnedSourceCommitSha: session.pinnedSourceCommitSha,
      expectedTreeSha: session.expectedTreeSha,
      lockedPaths: session.lockedPaths,
    });
    const configured = await verify(
      location.ref,
      location.repository ? githubCloneUrl(location.repository) : undefined,
      worktreeCandidate,
    );
    if (!prHead || configured.verificationError || (configured.reachableRefVerified && configured.observedHeadSha === prHead.headSha)) {
      return configured;
    }

    const pullRef = `refs/pull/${prHead.number}/head`;
    const why = configured.reachableRefVerified
      ? `The configured source has ${location.ref} at ${configured.observedHeadSha}, but ${prHead.url} is at ${prHead.headSha}.`
      : `The configured source does not serve ${location.ref}.`;
    const fromPullRequest = await verify(pullRef, githubCloneUrl(prHead.repository));
    if (!fromPullRequest.reachableRefVerified) {
      // Nothing better was found. A reachable configured ref still stands, with the mismatch noted.
      const fallback = configured.reachableRefVerified ? configured : fromPullRequest;
      return {
        ...fallback,
        verificationNotes: [
          ...(configured.verificationNotes ?? []),
          why,
          ...(fromPullRequest.verificationNotes ?? []),
        ],
      };
    }
    const lagging = fromPullRequest.observedHeadSha !== prHead.headSha
      ? [`${pullRef} is at ${fromPullRequest.observedHeadSha}, while GitHub reports ${prHead.headSha} as the pull request head; GitHub may not have updated the pull ref yet.`]
      : [];
    return {
      ...fromPullRequest,
      verificationNotes: [
        `${why} Verified the pull request head ${pullRef} from ${prHead.repository} instead.`,
        ...lagging,
        ...(fromPullRequest.verificationNotes ?? []),
      ],
    };
  }

  async verifyGit(params: {
    handoffId: string;
    candidateRef: string;
    remoteUrlOrPath?: string;
  }): Promise<HandoffResultEnvelopeV2> {
    const session = this.requireSession(params.handoffId);
    const latestTurn = this.requireLatestTurn(params.handoffId);
    if (session.lifecycleStatus !== "settled" && session.lifecycleStatus !== "failed") {
      throw new BridgeError("BUSY_ACTIVE_TURN", "Attach to settle the current turn before updating its verification result.");
    }
    const remoteSource =
      params.remoteUrlOrPath ?? session.remoteUrlOrPath ?? session.localRepoPath;

    if (!remoteSource) {
      throw new BridgeError(
        "INVALID_INPUT",
        `No remoteUrlOrPath or localRepoPath configured on handoff "${params.handoffId}" to fetch "${params.candidateRef}".`,
      );
    }

    // An explicitly named remote is the caller's choice and is not replaced by a pull request head.
    const observed = await this.observeCandidate(session, params.candidateRef, latestTurn.reported, {
      remoteSource: params.remoteUrlOrPath,
      requireWorktreeCandidate: latestTurn.observed?.candidateSource === "local_worktree",
      preferPullRequestHead: params.remoteUrlOrPath === undefined,
    });
    const verifiedPublishHeadSha = this.verifiedHead(session, observed);

    const evaluated = evaluateOrchestratorDirective({
      mode: session.mode,
      publicationAttempted: this.store.getPublicationLedger(session.handoffId).attempted,
      lifecycleStatus: session.lifecycleStatus,
      publisherOwner: session.publisherOwner,
      // Rechecking this turn is not another response from the target.
      priorSameBlockerStreak: Math.max(0, session.sameBlockerStreak - 1),
      priorBlockerFingerprint: session.lastBlockerFingerprint,
      evidenceSourceRefs: session.envelope.priorEvidence.map((item) => item.sourceRef),
      reported: latestTurn.reported,
      observed,
    });

    this.store.updateVerifiedGitSnapshot({
      handoffId: session.handoffId,
      turnId: latestTurn.turnId,
      observed,
      directive: evaluated.directive,
      verifiedPublishHeadSha,
      headRef: params.candidateRef,
      now: new Date().toISOString(),
    });

    const refreshedSession = this.requireSession(params.handoffId);
    const refreshedTurn = this.requireLatestTurn(params.handoffId);
    return this.buildEnvelopeFromRecords(refreshedSession, refreshedTurn);
  }

  async abortHandoff(params: {
    handoffId: string;
    expectedTurnId?: string;
    localOnly?: boolean;
    reason?: string;
  }): Promise<HandoffResultEnvelopeV2> {
    const session = this.requireSession(params.handoffId);
    const turn = this.requireLatestTurn(params.handoffId, params.expectedTurnId);
    if (turn.dispatchState === "aborted" || turn.dispatchState === "settled" || turn.dispatchState === "failed") {
      return this.buildEnvelopeFromRecords(session, turn);
    }
    const recordedTransport = this.sessionTransport(session);
    if (hasPendingReply(turn) && !params.localOnly) {
      throw new BridgeError("INVALID_CONTRACT_CONFLICT", "The target already replied. Retry verification of the saved reply.");
    }
    // Local-only abandonment never touches Chrome or remote processes, even if the operator changed the target URL.
    if (params.localOnly || (recordedTransport !== "gateway" && turn.dispatchState === "prepared")) {
      if (recordedTransport === "gateway") {
        throw new BridgeError("INVALID_INPUT", "localOnly applies to non-Gateway handoffs or existing browser chats.");
      }
      if (!this.store.markAborted(session.handoffId, turn.turnId, params.reason ?? `Local ${recordedTransport} handoff closed.`,
        new Date().toISOString(), turn.dispatchState, Boolean(params.localOnly && hasPendingReply(turn)))) {
        throw new BridgeError("BUSY_ACTIVE_TURN", "The turn changed while closing the handoff. Attach to check its current state.");
      }
      return this.buildEnvelopeFromRecords(this.requireSession(session.handoffId), this.requireLatestTurn(session.handoffId));
    }
    const target = this.targetForSession(session);
    if (target.transport === "desktop") {
      throw new BridgeError(
        "INVALID_CONTRACT_CONFLICT",
        "An existing Claude Desktop session cannot be force-cancelled safely by the bridge. Pass localOnly=true to close local tracking without affecting the live chat.",
      );
    }
    if (target.transport === "browser") {
      throw new BridgeError("INVALID_CONTRACT_CONFLICT", "A browser chat cannot safely stop a specific run. Inspect the chat; localOnly=true closes tracking without stopping Robo.");
    }
    if (!session.remoteSessionKey || !turn.runId) {
      throw new BridgeError("RECONCILIATION_UNCERTAIN", "Cannot abort without an accepted run ID. Attach to this handoff to reconcile its submission.");
    }
    if (target.transport === "a2a") {
      if (!turn.runId.startsWith("a2a-msg:")) {
        if (!(await this.a2a(target).cancelTask(turn.runId))) {
          throw new BridgeError("RECONCILIATION_UNCERTAIN", "Remote A2A agent did not confirm cancellation of this task. Attach to observe its outcome.");
        }
      }
      this.store.markAborted(session.handoffId, turn.turnId, params.reason ?? "Aborted by local orchestrator.", new Date().toISOString(), turn.dispatchState);
      return this.buildEnvelopeFromRecords(this.requireSession(session.handoffId), this.requireLatestTurn(session.handoffId));
    }
    if (target.transport === "codex") {
      if (!session.remoteSessionId || !(await this.codex(target).interruptTurn(session.remoteSessionId, turn.runId, this.resolveExecutionCwd(session, target.cwd)))) {
        throw new BridgeError("RECONCILIATION_UNCERTAIN", "Codex app-server did not confirm turn interruption. Attach to observe its outcome.");
      }
      this.store.markAborted(session.handoffId, turn.turnId, params.reason ?? "Aborted by local orchestrator.", new Date().toISOString(), turn.dispatchState);
      return this.buildEnvelopeFromRecords(this.requireSession(session.handoffId), this.requireLatestTurn(session.handoffId));
    }
    if (target.transport === "acp") {
      if (!session.remoteSessionId || !(await this.acp(target).cancelPrompt(session.remoteSessionId, turn.runId))) {
        throw new BridgeError("RECONCILIATION_UNCERTAIN", "ACP agent did not confirm prompt cancellation. Attach to observe its outcome.");
      }
      this.store.markAborted(session.handoffId, turn.turnId, params.reason ?? "Aborted by local orchestrator.", new Date().toISOString(), turn.dispatchState);
      return this.buildEnvelopeFromRecords(this.requireSession(session.handoffId), this.requireLatestTurn(session.handoffId));
    }
    const client = new OpenClawGatewayClient(target, this.config.dataDir);
    if (!await client.abortRun(session.remoteSessionKey, turn.runId)) {
      throw new BridgeError("RECONCILIATION_UNCERTAIN", "Gateway did not confirm cancellation of this run. Attach to observe its outcome.");
    }
    this.store.markAborted(session.handoffId, turn.turnId, params.reason ?? "Aborted by local orchestrator.", new Date().toISOString());
    return this.buildEnvelopeFromRecords(this.requireSession(session.handoffId), this.requireLatestTurn(session.handoffId));
  }

  /**
   * Closes an uncertain turn as failed so the same handoff (and its remote session) can continue,
   * when an operator has checked the target and the bridge can prove nothing was published.
   * Unlike abort, the handoff stays open. A fresh attach runs first, so a turn the bridge can
   * still resolve is resolved normally instead.
   */
  async reconcileUncertainTurn(params: { handoffId: string; reason: string; expectedTurnId?: string }): Promise<HandoffResultEnvelopeV2> {
    const reason = params.reason.trim();
    if (reason.length < 10) {
      throw new BridgeError("INVALID_INPUT", "Give the reason the uncertain turn can be closed (what you checked on the target).");
    }
    const selected = this.requireLatestTurn(params.handoffId, params.expectedTurnId);
    if (params.expectedTurnId && (selected.dispatchState !== "uncertain" || hasPendingReply(selected))) {
      throw new BridgeError("INVALID_CONTRACT_CONFLICT", "Only the selected uncertain turn without a saved reply can be closed.");
    }
    const attached = await this.attachHandoff({ handoffId: params.handoffId, expectedTurnId: selected.turnId, waitBudgetMs: 0 });
    if (attached.lifecycleStatus !== "uncertain") {
      return attached;
    }
    const session = this.requireSession(params.handoffId);
    const turn = this.requireLatestTurn(params.handoffId, selected.turnId);
    if (turn.dispatchState !== "uncertain") {
      return this.buildEnvelopeFromRecords(session, turn);
    }
    if (turn.kind === "authorize_publish") {
      throw new BridgeError(
        "PUBLISH_GATE_BLOCKED",
        "This uncertain turn authorized publication. Verify the pull request and attach or abort instead; it cannot be closed as a plain failure.",
      );
    }
    // A publication attempt, or a publication record that changed while this turn was out, may
    // belong to this turn. An older record (an earlier turn reported an existing pull request)
    // says nothing about this one.
    const ledger = this.store.getPublicationLedger(session.handoffId);
    const ledgerChangedDuringTurn =
      ledger.prState !== "none" && (!ledger.updatedAt || ledger.updatedAt >= turn.createdAt);
    if (ledger.attempted || ledgerChangedDuringTurn) {
      throw new BridgeError(
        "RECONCILIATION_UNCERTAIN",
        `This handoff's publication record (${ledger.prState}) may belong to the uncertain turn. Attach or abort it instead of closing the turn.`,
      );
    }
    const update = session.envelope.gitContext.updatePullRequest;
    if (update) {
      const pr = await this.githubReconciler.reconcilePullRequestUpdate({
        repoId: session.repoId,
        url: update.url,
        expectedHeadSha: update.expectedHeadSha,
        publishedTreeSha: session.expectedTreeSha ?? "",
      });
      if (!pr.headSha || pr.headSha.toLowerCase() !== update.expectedHeadSha.toLowerCase()) {
        throw new BridgeError(
          "RECONCILIATION_UNCERTAIN",
          `The pull request is no longer at its pre-publish head (${pr.note}). Inspect it before closing the turn.`,
        );
      }
    }
    return await this.finalizeSettledTurn({
      session,
      turn,
      runFailedError:
        `Closed by the operator as failed: ${reason}` +
        (turn.errorText ? ` (bridge state before closing: ${turn.errorText})` : ""),
    });
  }

  private async reconcileUndispatchedTurn(
    session: SessionRecord,
    turn: TurnRecord,
    target: GatewayTargetConfig,
    client: OpenClawGatewayClient,
  ): Promise<void> {
    const { handoffId, remoteSessionKey } = session;
    const { turnId } = turn;
    const recordUncertain = (errorText: string) =>
      this.store.markTurnUncertain({ handoffId, turnId, errorText, now: new Date().toISOString() });
    const recordAccepted = (runId: string, key: string, sessionId?: string) =>
      this.store.recordDispatched({
        handoffId, turnId, runId, remoteSessionKey: key, remoteSessionId: sessionId,
        remoteSessionUrl: buildPrettySessionUrl({ originUrl: target.url, agentId: target.agentId, label: session.title, sessionKey: key }),
        now: new Date().toISOString(),
      });

    // Older 'dispatch_pending' rows predate the pre-I/O claim and may have reached the Gateway.
    if (turn.dispatchState !== "prepared") {
      if (!remoteSessionKey) {
        recordUncertain("The original submission has no recorded session key. Inspect the Gateway before starting another handoff.");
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
      const matching = history.messages.filter((m) =>
        m.role === "user" && m.text === turn.promptText && m.runId && (!expectedRunId || m.runId === expectedRunId));
      const runId = history.acceptedRunId ?? (matching.length === 1 ? matching[0]?.runId : undefined);
      if (history.sessionKey !== remoteSessionKey || !history.sessionId ||
          (session.remoteSessionId && session.remoteSessionId !== history.sessionId) || !runId) {
        recordUncertain("No exact acceptance record for this turn in the bound Gateway session. Inspect the session or attach again when its receipt becomes visible.");
        return;
      }
      recordAccepted(runId, remoteSessionKey, history.sessionId);
      return;
    }

    // Fail authentication read-only, while the never-submitted intent is still safe to resume.
    await client.health();
    const initialParams = turn.kind === "initial" && turn.createParamsJson
      ? JSON.parse(turn.createParamsJson) as Parameters<OpenClawGatewayClient["createSession"]>[0] : undefined;
    if (!remoteSessionKey || (turn.kind === "initial" && initialParams?.key !== remoteSessionKey)) {
      throw new BridgeError("INVALID_INPUT", "Prepared turn has no matching target session key.");
    }
    if (!this.store.claimDispatch(handoffId, turnId)) return;
    let result;
    try {
      result = initialParams ? await client.createSession(initialParams) : await client.sendChat({
        sessionKey: remoteSessionKey, sessionId: session.remoteSessionId,
        agentId: target.agentId, message: turn.promptText, idempotencyKey: turn.idempotencyKey,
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
      this.store.settleTurn({ handoffId, turnId, lifecycleStatus: "failed", dispatchState: "failed",
        observed: { reachableRefVerified: false, reconciledPrState: "none", verificationNotes: [error] },
        directive: { action: "ESCALATE_TO_HUMAN", reason: error, remainingTurnBudget: null },
        sameBlockerStreak: 0, errorText: error, now: new Date().toISOString() });
      return;
    }
    if (result.runId) {
      recordAccepted(result.runId, remoteSessionKey, "sessionId" in result ? result.sessionId : session.remoteSessionId);
    } else {
      recordUncertain("Gateway returned a session without a run ID. Attach to look for this exact submission.");
    }
  }

  private async finalizeSettledTurn(params: {
    session: SessionRecord;
    turn: TurnRecord;
    terminalReplyText?: string;
    runFailedError?: string;
    a2aInputRequired?: boolean;
  }): Promise<HandoffResultEnvelopeV2> {
    const { session, turn, runFailedError, a2aInputRequired } = params;
    const rawReply =
      params.terminalReplyText?.trim()
        ? params.terminalReplyText
        : a2aInputRequired
          ? "Remote A2A agent requested additional input (TASK_STATE_INPUT_REQUIRED)."
          : undefined;
    const now = new Date().toISOString();
    const pubLedger = this.store.getPublicationLedger(session.handoffId);

    if (runFailedError) {
      const prCheck = await this.githubReconciler.reconcilePullRequest({
        repoId: session.repoId,
        headRef: pubLedger.headRef ?? session.sourceRemoteRef,
        headSha: pubLedger.headSha ?? session.pinnedSourceCommitSha,
        handoffId: session.handoffId,
        priorState: pubLedger.attempted || pubLedger.prUrl ? pubLedger.prState : "none",
        priorUrl: pubLedger.prUrl,
      });
      const observed: ObservedResult = {
        reachableRefVerified: false,
        reconciledPrState: prCheck.prState,
        reconciledPrUrl: prCheck.prUrl,
        verificationNotes: [runFailedError],
      };
      const evalRes = evaluateOrchestratorDirective({
        mode: session.mode,
        lifecycleStatus: "failed",
        publisherOwner: session.publisherOwner,
        priorSameBlockerStreak: session.sameBlockerStreak,
        priorBlockerFingerprint: session.lastBlockerFingerprint,
        evidenceSourceRefs: session.envelope.priorEvidence.map((item) => item.sourceRef),
        observed,
      });

      this.store.settleTurn({
        handoffId: session.handoffId,
        turnId: turn.turnId,
        lifecycleStatus: "failed",
        dispatchState: "failed",
        observed,
        directive: evalRes.directive,
        sameBlockerStreak: evalRes.sameBlockerStreak,
        lastBlockerFingerprint: evalRes.blockerFingerprint,
        errorText: runFailedError,
        now,
      });

      return this.buildEnvelopeFromRecords(
        this.requireSession(session.handoffId),
        this.requireLatestTurn(session.handoffId),
      );
    }

    if (!rawReply?.trim()) {
      this.store.markTurnUncertain({ handoffId: session.handoffId, turnId: turn.turnId,
        errorText: "Run reached a terminal state, but its exact reply is unavailable. Inspect this target session before continuing.", now });
      return this.buildRunningOrUncertainResult(this.requireSession(session.handoffId), this.requireLatestTurn(session.handoffId));
    }
    const reported = parseReportedResult(rawReply, this.sessionTransport(session), {
      a2aInputRequired,
    });

    this.store.checkpointReply(turn, rawReply, reported, now);
    const saved = this.requireLatestTurn(session.handoffId);
    if (saved.turnId !== turn.turnId || !hasPendingReply(saved)) {
      return this.inspectHandoff({ handoffId: session.handoffId, expectedTurnId: turn.turnId });
    }
    return await this.verifyCheckpoint(session, saved);
  }

  private async verifyCheckpoint(session: SessionRecord, turn: TurnRecord & { rawReplyText: string; reported: ReportedResult }): Promise<HandoffResultEnvelopeV2> {
    const reported = turn.reported;
    const pubLedger = this.store.getPublicationLedger(session.handoffId);
    const localCandidateSha = session.publisherOwner === "remote_gated" && !session.envelope.requestedCapabilities.allowBranchPush &&
      this.resolveExecutionCwd(session) ? reported.candidateCommitSha : undefined;
    const candidateRef = reported.candidateRef ?? localCandidateSha ?? session.sourceRemoteRef ??
      (session.mode === "verify_only" && session.publisherOwner === "none" ? session.pinnedSourceCommitSha : undefined);
    let observed: ObservedResult;
    try {
      observed = await this.observeCandidate(session, candidateRef, reported);
      if (observed.verificationError) throw new BridgeError("RECONCILIATION_UNCERTAIN", observed.verificationError);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.store.recordVerificationError(turn, message);
      return this.inspectHandoff({ handoffId: session.handoffId, expectedTurnId: turn.turnId });
    }
    const verifiedPublishHeadSha = this.verifiedHead(session, observed);

    const evaluated = evaluateOrchestratorDirective({
      mode: session.mode,
      lifecycleStatus: "settled",
      publicationAttempted: pubLedger.attempted,
      publisherOwner: session.publisherOwner,
      priorSameBlockerStreak: session.sameBlockerStreak,
      priorBlockerFingerprint: session.lastBlockerFingerprint,
      evidenceSourceRefs: session.envelope.priorEvidence.map((item) => item.sourceRef),
      reported,
      observed,
    });

    this.store.settleTurn({
      handoffId: session.handoffId,
      turnId: turn.turnId,
      lifecycleStatus: "settled",
      dispatchState: "settled",
      rawReplyText: turn.rawReplyText,
      reported,
      observed,
      directive: evaluated.directive,
      sameBlockerStreak: evaluated.sameBlockerStreak,
      lastBlockerFingerprint: evaluated.blockerFingerprint,
      verifiedPublishHeadSha,
      headRef: candidateRef,
      now: new Date().toISOString(),
    });

    return this.inspectHandoff({ handoffId: session.handoffId, expectedTurnId: turn.turnId });
  }

  private buildRunningOrUncertainResult(
    session: SessionRecord,
    turn: TurnRecord,
    override?: DirectiveOverride,
  ): HandoffResultEnvelopeV2 {
    const pubLedger = this.store.getPublicationLedger(session.handoffId);
    const verificationPending = hasPendingReply(turn);
    const status = turn.dispatchState === "uncertain" && !verificationPending ? "uncertain" : "running";
    const observed: ObservedResult = turn.observed ?? {
      reachableRefVerified: false,
      reconciledPrState: verificationPending && pubLedger.prState === "none" ? "unknown" : pubLedger.prState,
      reconciledPrUrl: pubLedger.prUrl,
      ...(turn.errorText ? { verificationNotes: [turn.errorText] } : {}),
    };
    const evaluated = evaluateOrchestratorDirective({
      mode: session.mode,
      lifecycleStatus: status,
      publisherOwner: session.publisherOwner,
      priorSameBlockerStreak: session.sameBlockerStreak,
      priorBlockerFingerprint: session.lastBlockerFingerprint,
      evidenceSourceRefs: session.envelope.priorEvidence.map((item) => item.sourceRef),
      observed,
    });
    return {
      schemaVersion: "0.2",
      handoffId: session.handoffId,
      targetId: session.targetId,
      remoteSessionKey: session.remoteSessionKey,
      remoteSessionUrl: session.remoteSessionUrl,
      turnNumber: turn.turnNumber,
      runId: turn.runId ?? "pending_reconciliation",
      turnId: turn.turnId,
      dispatchState: turn.dispatchState,
      rawReplyText: turn.rawReplyText,
      verificationPending,
      verificationError: verificationPending ? turn.errorText : undefined,
      lifecycleStatus: status,
      reported: turn.reported,
      observed,
      orchestratorDirective: override
        ? { ...override, remainingTurnBudget: evaluated.directive.remainingTurnBudget }
        : evaluated.directive,
    };
  }

  private buildEnvelopeFromRecords(
    session: SessionRecord,
    turn: TurnRecord,
  ): HandoffResultEnvelopeV2 {
    if (hasPendingReply(turn)) {
      return this.buildRunningOrUncertainResult(session, turn, {
        action: "POLL_ATTACH",
        reason: turn.errorText ?? "Reply received; candidate verification is pending.",
      });
    }
    const pubLedger = this.store.getPublicationLedger(session.handoffId);
    const observed: ObservedResult = turn.observed ?? {
      reachableRefVerified: false,
      reconciledPrState: pubLedger.prState,
      reconciledPrUrl: pubLedger.prUrl,
    };
    const directive = turn.dispatchState === "aborted" && session.remoteSessionKey?.startsWith("browser:")
      ? {
          action: "ESCALATE_TO_HUMAN" as const,
          reason: "Local tracking closed. The bridge did not stop a remote browser run.",
          remainingTurnBudget: null,
        }
      : turn.directive ??
      evaluateOrchestratorDirective({
        mode: session.mode,
        lifecycleStatus: session.lifecycleStatus,
        publisherOwner: session.publisherOwner,
        priorSameBlockerStreak: session.sameBlockerStreak,
        priorBlockerFingerprint: session.lastBlockerFingerprint,
        evidenceSourceRefs: session.envelope.priorEvidence.map((item) => item.sourceRef),
        reported: turn.reported,
        observed,
      }).directive;

    return {
      schemaVersion: "0.2",
      handoffId: session.handoffId,
      targetId: session.targetId,
      remoteSessionKey: session.remoteSessionKey,
      remoteSessionUrl: session.remoteSessionUrl,
      turnNumber: turn.turnNumber,
      runId: turn.runId ?? "unassigned",
      turnId: turn.turnId,
      dispatchState: turn.dispatchState,
      rawReplyText: turn.rawReplyText,
      verificationPending: hasPendingReply(turn),
      lifecycleStatus: session.lifecycleStatus,
      reported: turn.reported,
      observed,
      orchestratorDirective: directive,
    };
  }

  private requireSession(handoffId: string): SessionRecord {
    const s = this.store.getSession(handoffId);
    if (!s) {
      throw new BridgeError("HANDOFF_NOT_FOUND", `Unknown handoffId "${handoffId}".`);
    }
    return s;
  }

  private requireLatestTurn(handoffId: string, expectedTurnId?: string): TurnRecord {
    const t = this.store.getLatestTurn(handoffId);
    if (!t) {
      throw new BridgeError(
        "HANDOFF_NOT_FOUND",
        `No turn records found for handoffId "${handoffId}".`,
      );
    }
    if (expectedTurnId && t.turnId !== expectedTurnId) {
      throw new BridgeError("INVALID_CONTRACT_CONFLICT", "The selected turn changed. Inspect the handoff again.");
    }
    return t;
  }
}
