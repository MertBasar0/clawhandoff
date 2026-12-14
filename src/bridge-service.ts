import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { githubCloneUrl, parseCandidateRef, type CandidateRefLocation } from "./candidate-ref.js";
import {
  normalizeDesignCanvasConfig,
  normalizeDesignFiles,
  normalizeDesignOutputDirectories,
  normalizeDesignOutputFiles,
  sameCanonicalPath,
} from "./claude-design-paths.js";
import {
  compileClaudeDesignPrompt,
  listClaudeDesktopSessions,
  readClaudeDesktopSession,
} from "./claude-design-session.js";
import type {
  ClaudeDesignCanvasInput,
  ClaudeDesignContract,
  ClaudeDesktopTargetConfig,
  ClaudeSessionSummary,
  ExistingSessionSelector,
} from "./claude-design-types.js";
import { evaluateOrchestratorDirective } from "./directive.js";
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
  createDefaultTransportAdapters,
  type DirectiveOverride,
  type TransportAdapter,
  type TransportHostContext,
} from "./transports/index.js";
import {
  BridgeError,
  type BridgeConfig,
  type BridgeTargetConfig,
  type HandoffResultEnvelopeV2,
  type ObservedResult,
  type PreflightResult,
  type ReportedResult,
  type SessionRecord,
  type TargetTransport,
  type TurnRecord,
} from "./types.js";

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

function hasPendingReply(turn: TurnRecord): turn is TurnRecord & { rawReplyText: string; reported: ReportedResult } {
  return (turn.dispatchState === "dispatched" || turn.dispatchState === "uncertain")
    && typeof turn.rawReplyText === "string" && turn.reported !== undefined;
}

export class BridgeService {
  private readonly config: BridgeConfig;
  private readonly store: BridgeStore;
  private readonly gitVerifier: GitVerifier;
  private readonly githubReconciler: GitHubReconciler;
  private readonly transports: Map<TargetTransport, TransportAdapter<BridgeTargetConfig>>;
  private readonly transportHost: TransportHostContext;
  private readonly inFlightMutations = new Set<string>();
  private readonly inFlightStarts = new Map<string, InFlightDesignStart>();

  constructor(
    config: BridgeConfig,
    options?: { transports?: Map<TargetTransport, TransportAdapter<BridgeTargetConfig>> },
  ) {
    this.config = config;
    const dbPath = join(config.dataDir, "bridge-state.sqlite");
    this.store = new BridgeStore(dbPath);
    this.gitVerifier = new GitVerifier(config.dataDir, config.git);
    this.githubReconciler = new GitHubReconciler(config.ghCliPath);
    this.transports = options?.transports ?? createDefaultTransportAdapters();
    this.transportHost = {
      config: this.config,
      store: this.store,
      githubReconciler: this.githubReconciler,
      resolveExecutionCwd: (session, fallbackCwd) => this.resolveExecutionCwd(session, fallbackCwd),
      requireSession: (handoffId) => this.requireSession(handoffId),
      requireLatestTurn: (handoffId, expectedTurnId) => this.requireLatestTurn(handoffId, expectedTurnId),
      inspectHandoff: (params) => this.inspectHandoff(params),
      finalizeSettledTurn: (params) => this.finalizeSettledTurn(params),
      buildRunningOrUncertainResult: (session, turn, override) =>
        this.buildRunningOrUncertainResult(session, turn, override),
      buildEnvelopeFromRecords: (session, turn) => this.buildEnvelopeFromRecords(session, turn),
    };
  }

  async close(): Promise<void> {
    this.store.close();
    await Promise.all([...this.transports.values()].map((adapter) => adapter.close()));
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

  private adapterFor(transport: TargetTransport): TransportAdapter<BridgeTargetConfig> {
    const adapter = this.transports.get(transport);
    if (!adapter) {
      throw new BridgeError("INVALID_INPUT", `No transport adapter registered for "${transport}".`);
    }
    return adapter;
  }

  private adapterForTarget(target: BridgeTargetConfig): TransportAdapter<BridgeTargetConfig> {
    return this.adapterFor(target.transport ?? "gateway");
  }

  private buildRemoteSessionKey(target: BridgeTargetConfig, handoffId: string): string {
    return this.adapterForTarget(target).buildRemoteSessionKey(target, handoffId);
  }

  private sessionTransport(session: SessionRecord): TargetTransport {
    const key = session.remoteSessionKey ?? "";
    if (key.startsWith("desktop:")) return "desktop";
    if (key.startsWith("browser:")) return "browser";
    if (key.startsWith("a2a:")) return "a2a";
    if (key.startsWith("codex:")) return "codex";
    if (key.startsWith("acpx:")) return "acpx" as TargetTransport;
    if (key.startsWith("acp:")) return "acp";
    return "gateway";
  }

  private sessionMatchesTarget(session: SessionRecord, target: BridgeTargetConfig): boolean {
    if (!session.remoteSessionKey) return false;
    return this.adapterForTarget(target).matchesSession(session, target);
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
    return await this.adapterForTarget(target).preflight(target, params, this.transportHost);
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
    const adapter = this.adapterForTarget(target);
    let isolatedWorktreePath: string | undefined;
    let effectiveLocalRepoPath = source.localRepoPath;
    if (params.worktreeName && adapter.supportsLocalWorktree) {
      const targetCwd = "cwd" in target ? target.cwd : undefined;
      const worktreeSourceRepo = source.localRepoPath ?? targetCwd;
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
    const initialRemoteSessionUrl = adapter.initialRemoteSessionUrl?.(target);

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
      return await this.adapterForTarget(target).attachTurn(
        session,
        latestTurn,
        target,
        waitBudgetMs,
        this.transportHost,
      );
    } finally {
      this.inFlightMutations.delete(params.handoffId);
    }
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
    return await this.adapterForTarget(target).abortTurn(
      session,
      turn,
      target,
      { reason: params.reason },
      this.transportHost,
    );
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
