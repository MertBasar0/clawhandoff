import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  extractTurnArtifact,
  isArtifactMode,
  isAttestedReviewPass,
  type ArtifactExtraction,
} from "./artifact.js";
import {
  listAntigravityDesktopSessions,
  readAntigravityDesktopSession,
} from "./antigravity-desktop-session.js";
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
  ClaudeDesktopSessionProfile,
  ClaudeDesktopTargetConfig,
  ClaudeSessionSummary,
  ExistingSessionSelector,
} from "./claude-design-types.js";
import { evaluateOrchestratorDirective } from "./directive.js";
import {
  classifyInterruptedCommit,
  linkStagedArtifact,
  parseArtifactCommitRecord,
  removeStagedFile,
  resolveDeliveryDestination,
  resolveDeliveryRoot,
  stageArtifactFile,
  type ArtifactCommitRecord,
  type FileCommitRecord,
} from "./file-delivery.js";
import { GitVerifier } from "./git-verifier.js";
import { GitHubReconciler } from "./github-reconciler.js";
import {
  compileArtifactReviewPrompt,
  compileAuthorizePublishPrompt,
  compileFollowupPrompt,
  compileInitialHandoffPrompt,
  parseProducerResult,
  parseReportedResult,
  parseReviewResult,
} from "./prompt-compiler.js";
import { validateReceiverRoots } from "./receiver-sandbox.js";
import { StartExistingHandoffInputSchema, validateAndNormalizeEnvelope } from "./schema.js";
import { TurnForeground, type ForegroundObserver } from "./turn-foreground.js";
import { BridgeStore } from "./store.js";
import {
  contractFingerprint,
  inferTransportFromSessionKey,
  targetFingerprint,
} from "./target-identity.js";
import {
  createDefaultTransportAdapters,
  type DirectiveOverride,
  type TransportAdapter,
  type TransportHostContext,
} from "./transports/index.js";
import {
  BridgeError,
  type A2AObservedExtensionResult,
  type AntigravityDesktopObservedResult,
  type AntigravityDesktopTargetConfig,
  type AntigravitySessionSummary,
  type ArtifactDeliveryContract,
  type ArtifactDeliveryResult,
  type BridgeConfig,
  type BridgeTargetConfig,
  type ClaudeCliObservedResult,
  type DeliveryDiagnosis,
  type HandoffEnvelopeV2,
  type HandoffMode,
  type HandoffResultEnvelopeV2,
  type HandoffSummary,
  type LifecycleStatus,
  type ObservedResult,
  type OrchestratorDirective,
  type PreflightResult,
  type ReportedResult,
  type SessionRecord,
  type TargetTransport,
  type TurnRecord,
} from "./types.js";
import { GitArtifactVerifier } from "./verifiers/index.js";

interface IncomingDesignRequestSpec {
  targetId: string;
  targetFp: string;
  selector: ExistingSessionSelector;
  requestId: string;
  profile: ClaudeDesktopSessionProfile;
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

type ProducedArtifact = Extract<ArtifactExtraction, { ok: true }>;

function requiresReview(session: SessionRecord): boolean {
  return session.envelope.delivery?.requireReview === true;
}

/** An interrupted file commit. Only attach may resolve it, from the files themselves. */
function isUncertainCommit(turn: TurnRecord): boolean {
  return turn.kind === "commit_artifact" && turn.dispatchState === "uncertain";
}

function commitObserved(delivery?: ArtifactDeliveryResult, note?: string): ObservedResult {
  return {
    reachableRefVerified: false,
    reconciledPrState: "none",
    ...(delivery ? { artifact: { sha256: delivery.sha256, bytes: delivery.bytes }, delivery } : {}),
    ...(note ? { verificationNotes: [note] } : {}),
  };
}

function fileDelivery(record: FileCommitRecord, state: "committed" | "not_committed"): ArtifactDeliveryResult {
  return {
    kind: "file",
    state,
    rootId: record.rootId,
    path: record.relativePath,
    resolvedPath: record.destinationPath,
    sha256: record.expectedSha256,
    bytes: record.bytes,
  };
}

export class BridgeService {
  private readonly config: BridgeConfig;
  private readonly store: BridgeStore;
  private readonly gitVerifier: GitVerifier;
  private readonly githubReconciler: GitHubReconciler;
  private readonly gitArtifactVerifier: GitArtifactVerifier;
  private readonly transports: Map<TargetTransport, TransportAdapter<BridgeTargetConfig>>;
  private readonly foreground: TurnForeground;
  private readonly transportHost: TransportHostContext;
  private readonly inFlightMutations = new Set<string>();
  private readonly inFlightStarts = new Map<string, InFlightDesignStart>();
  private readonly inFlightAntigravityStarts = new Map<
    string,
    { targetId: string; requestFingerprint: string; promise: Promise<HandoffResultEnvelopeV2> }
  >();

  constructor(
    config: BridgeConfig,
    options?: { foregroundObserver?: ForegroundObserver; transports?: Map<TargetTransport, TransportAdapter<BridgeTargetConfig>> },
  ) {
    this.config = config;
    const dbPath = join(config.dataDir, "bridge-state.sqlite");
    this.store = new BridgeStore(dbPath);
    this.foreground = new TurnForeground(this.store, config.dataDir, options?.foregroundObserver);
    this.gitVerifier = new GitVerifier(config.dataDir, config.git);
    this.githubReconciler = new GitHubReconciler(config.ghCliPath);
    this.gitArtifactVerifier = new GitArtifactVerifier({
      gitVerifier: this.gitVerifier,
      githubReconciler: this.githubReconciler,
      store: this.store,
      resolveExecutionCwd: (session) => this.resolveExecutionCwd(session),
    });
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

  private buildRemoteSessionKey(target: BridgeTargetConfig, handoffId: string, mode: HandoffMode): string {
    return this.adapterForTarget(target).buildRemoteSessionKey(target, handoffId, mode);
  }

  /** Bridge state, installed code and the operator's config must stay out of reach of delegated writes. */
  private protectedPaths(): string[] {
    return [
      this.config.dataDir,
      join(dirname(fileURLToPath(import.meta.url)), ".."),
      ...(this.config.configFilePath ? [this.config.configFilePath] : []),
    ];
  }

  private sessionTransport(session: SessionRecord): TargetTransport {
    return inferTransportFromSessionKey(session.remoteSessionKey);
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

  private requireWriteScope(
    target: BridgeTargetConfig,
    envelope: HandoffEnvelopeV2,
    worktreeName?: string,
  ): void {
    const requested = envelope.requestedCapabilities.receiverWriteRoots;
    const configured = target.transport === "acp" ? target.receiverWriteRoots : undefined;
    if (!requested && !configured) return;
    if (
      !requested ||
      !configured ||
      target.transport !== "acp" ||
      !target.cwd ||
      JSON.stringify([...requested].sort()) !== JSON.stringify([...configured].sort())
    ) {
      throw new BridgeError(
        "INVALID_CONTRACT_CONFLICT",
        "The receiver cannot enforce the requested write roots.",
        'Configure a local Linux transport: "acp" target with matching receiverWriteRoots and cwd, and invoke bridge_handoff_start_scoped.',
      );
    }
    if (
      !envelope.requestedCapabilities.allowCodeEdit ||
      envelope.requestedCapabilities.allowBranchPush ||
      envelope.publisherOwner !== "none" ||
      worktreeName
    ) {
      throw new BridgeError(
        "INVALID_CONTRACT_CONFLICT",
        "Scoped offline work requires an editable task with no publication or named worktree.",
      );
    }
    try {
      validateReceiverRoots(configured);
    } catch (err) {
      throw new BridgeError(
        "INVALID_CONTRACT_CONFLICT",
        err instanceof Error ? err.message : String(err),
      );
    }
    const overlaps = (a: string, b: string) =>
      a === b || a.startsWith(b + sep) || b.startsWith(a + sep);
    const protectedDirs = [
      realpathSync(this.config.dataDir),
      realpathSync(join(dirname(fileURLToPath(import.meta.url)), "..")),
    ];
    if (this.config.configFilePath) protectedDirs.push(this.config.configFilePath);
    if (configured.some((root) => protectedDirs.some((dir) => overlaps(dir, root)))) {
      throw new BridgeError(
        "INVALID_CONTRACT_CONFLICT",
        "Receiver roots must be separate from bridge state and installed program files.",
      );
    }
    for (const cwd of [target.cwd, envelope.gitContext.localRepoPath].filter((p): p is string => !!p)) {
      let resolvedCwd: string;
      try {
        resolvedCwd = realpathSync(cwd);
      } catch {
        throw new BridgeError(
          "INVALID_CONTRACT_CONFLICT",
          "The receiver working directory must exist and be inside its granted roots.",
        );
      }
      if (
        resolvedCwd !== cwd ||
        !configured.some((root) => cwd === root || cwd.startsWith(root + sep))
      ) {
        throw new BridgeError(
          "INVALID_CONTRACT_CONFLICT",
          "The receiver working directory must be inside its granted roots.",
        );
      }
    }
  }

  private targetForSession(session: SessionRecord): BridgeTargetConfig {
    const target = this.getTarget(session.targetId);
    this.requireWriteScope(target, session.envelope, session.worktreeName);
    if (!this.sessionMatchesTarget(session, target)) {
      throw new BridgeError(
        "INVALID_CONTRACT_CONFLICT",
        "The configured transport or destination differs from this handoff's recorded destination.",
      );
    }
    return target;
  }

  listHandoffs(params?: {
    targetId?: string;
    lifecycleStatus?: LifecycleStatus;
    limit?: number;
  }): { handoffs: HandoffSummary[]; count: number } {
    const handoffs = this.store.listSessions(params);
    return { handoffs, count: handoffs.length };
  }

  async listSessions(params: {
    targetId: string;
    title?: string;
  }): Promise<{ targetId: string; sessions: Array<ClaudeSessionSummary | AntigravitySessionSummary> }> {
    const target = this.getTarget(params.targetId);
    if (target.transport === "antigravity-desktop") {
      return {
        targetId: params.targetId,
        sessions: listAntigravityDesktopSessions(target, { title: params.title }),
      };
    }
    if (target.transport !== "desktop" || target.provider !== "claude") {
      throw new BridgeError(
        "INVALID_INPUT",
        "Session discovery requires a Claude desktop or Antigravity desktop target.",
      );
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
  }): Promise<ClaudeSessionSummary | AntigravitySessionSummary> {
    const target = this.getTarget(params.targetId);
    if (target.transport === "antigravity-desktop") {
      return readAntigravityDesktopSession(target, {
        sessionId: params.sessionId,
        cliSessionId: params.cliSessionId,
        title: params.title,
      }).summary;
    }
    if (target.transport !== "desktop" || target.provider !== "claude") {
      throw new BridgeError(
        "INVALID_INPUT",
        "Session inspection requires a Claude desktop or Antigravity desktop target.",
      );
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
    if (isArtifactMode(normalized.mode) && (target.transport !== "claude-cli" || params.worktreeName)) {
      throw new BridgeError(
        "INVALID_CONTRACT_CONFLICT",
        `Mode "${normalized.mode}" requires a claude-cli target, whose tools the bridge can attest, and no worktreeName.`,
      );
    }
    this.requireWriteScope(target, normalized, params.worktreeName);
    if (target.transport === "desktop" || target.transport === "antigravity-desktop") {
      throw new BridgeError(
        "INVALID_INPUT",
        "Existing desktop targets must be invoked via bridge_handoff_start_existing with an explicit existingSession selector.",
      );
    }
    if ((target.transport === "browser" || target.transport === "a2a") && params.worktreeName) {
      throw new BridgeError(
        "INVALID_INPUT",
        `A ${target.transport} target cannot create a local named worktree.`,
      );
    }

    // Idempotent requestId check: never create a duplicate handoff if retried with same requestId.
    const requestFingerprint = contractFingerprint({ targetId: params.targetId, envelope: normalized });
    const existing = this.store.getSessionByRequestId(normalized.requestId);
    if (existing) {
      if (
        (isArtifactMode(existing.mode) || isArtifactMode(normalized.mode)) &&
        existing.requestFingerprint !== requestFingerprint
      ) {
        throw new BridgeError(
          "INVALID_CONTRACT_CONFLICT",
          `requestId "${normalized.requestId}" is already bound to a different contract (${existing.handoffId}).`,
        );
      }
      const prior = existing.envelope.requestedCapabilities.receiverWriteRoots;
      const next = normalized.requestedCapabilities.receiverWriteRoots;
      if (
        (prior || next) &&
        (existing.targetId !== params.targetId ||
          JSON.stringify([...(prior ?? [])].sort()) !== JSON.stringify([...(next ?? [])].sort()))
      ) {
        throw new BridgeError(
          "INVALID_CONTRACT_CONFLICT",
          "The request ID is already bound to a different receiver write contract.",
        );
      }
      return await this.attachHandoff({
        handoffId: existing.handoffId,
        waitBudgetMs: params.waitBudgetMs,
      });
    }

    if (normalized.delivery?.kind === "file") {
      resolveDeliveryRoot(normalized.delivery.rootId, this.config.deliveryRoots, this.protectedPaths());
    }
    const reviewSubject = normalized.reviewOf ? this.requireReviewSubject(normalized) : undefined;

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

    const promptText = reviewSubject
      ? compileArtifactReviewPrompt({
          handoffId,
          turnId,
          outcome: envelopeWithTree.outcome,
          acceptanceCriteria: envelopeWithTree.acceptanceCriteria,
          artifact: reviewSubject,
        })
      : compileInitialHandoffPrompt({
          handoffId,
          turnId,
          envelope: envelopeWithTree,
          isolatedWorktreePath,
        });

    const remoteSessionKey = this.buildRemoteSessionKey(target, handoffId, envelopeWithTree.mode);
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
      ...(isArtifactMode(envelopeWithTree.mode) ? { requestFingerprint } : {}),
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
    if ((bound.profile ?? "design") !== incoming.profile) {
      throw new BridgeError(
        "INVALID_CONTRACT_CONFLICT",
        `requestId "${existing.requestId}" already exists with profile "${bound.profile ?? "design"}", not "${incoming.profile}".`,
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
    if (first.profile !== incoming.profile) {
      throw new BridgeError(
        "INVALID_CONTRACT_CONFLICT",
        `Concurrent call with requestId "${incoming.requestId}" specifies a different desktop session profile.`,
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
    if (target.transport === "antigravity-desktop") {
      return await this.startExistingAntigravityHandoff(target, params);
    }
    if (target.transport !== "desktop" || target.provider !== "claude") {
      throw new BridgeError(
        "INVALID_INPUT",
        `Target "${params.targetId}" is not a Claude desktop or Antigravity desktop target.`,
      );
    }

    if (isArtifactMode(params.envelope?.mode)) {
      throw new BridgeError(
        "INVALID_CONTRACT_CONFLICT",
        `Mode "${params.envelope!.mode}" requires a claude-cli target and bridge_handoff_start.`,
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
    const canvasRequested =
      typeof rawDesignCanvas === "boolean"
        ? rawDesignCanvas
        : Boolean(rawDesignCanvas && rawDesignCanvas.enabled !== false);
    const profile: ClaudeDesktopSessionProfile =
      params.profile ?? (params.designTask || canvasRequested ? "design" : "general");
    const taskTitle = params.designTask ? params.designTask.title : params.envelope?.title;
    const targetFp = targetFingerprint(target);

    const incomingSpec: IncomingDesignRequestSpec = {
      targetId: params.targetId,
      targetFp,
      selector: params.existingSession,
      requestId,
      profile,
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
      profile,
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
      profile,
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
      profile,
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

  private async startExistingAntigravityHandoff(
    target: AntigravityDesktopTargetConfig,
    params: ReturnType<typeof StartExistingHandoffInputSchema.parse>,
  ): Promise<HandoffResultEnvelopeV2> {
    if (
      params.designTask ||
      params.designCanvas !== undefined ||
      params.profile === "design" ||
      (params.files && params.files.length > 0) ||
      (params.outputFiles && params.outputFiles.length > 0) ||
      (params.outputDirectories && params.outputDirectories.length > 0)
    ) {
      throw new BridgeError(
        "INVALID_CONTRACT_CONFLICT",
        "Claude Design task/canvas/file options apply only to Claude desktop targets. Supply a HandoffEnvelopeV2 `envelope` for Antigravity desktop targets.",
      );
    }
    if (!params.envelope) {
      throw new BridgeError(
        "INVALID_INPUT",
        "Antigravity desktop handoffs require a HandoffEnvelopeV2 `envelope`.",
      );
    }
    if (isArtifactMode(params.envelope.mode)) {
      throw new BridgeError(
        "INVALID_CONTRACT_CONFLICT",
        `Mode "${params.envelope.mode}" requires a claude-cli target and bridge_handoff_start.`,
      );
    }

    const envelope = validateAndNormalizeEnvelope(
      {
        ...params.envelope,
        publisherOwner: params.envelope.publisherOwner ?? "none",
      },
      "none",
    );
    this.requireWriteScope(target, envelope);

    const targetFp = targetFingerprint(target);
    const reqFp = contractFingerprint({
      targetId: params.targetId,
      targetFp,
      existingSession: params.existingSession,
      envelope,
    });
    const requestId = envelope.requestId;

    const active = this.inFlightAntigravityStarts.get(requestId);
    if (active) {
      if (active.targetId !== params.targetId || active.requestFingerprint !== reqFp) {
        throw new BridgeError(
          "INVALID_CONTRACT_CONFLICT",
          `Concurrent call with requestId "${requestId}" carries a different Antigravity desktop target or contract.`,
        );
      }
      return await active.promise;
    }

    const persisted = this.store.getSessionByRequestId(requestId);
    if (persisted) {
      if (persisted.targetId !== params.targetId || persisted.requestFingerprint !== reqFp) {
        throw new BridgeError(
          "INVALID_CONTRACT_CONFLICT",
          `requestId "${requestId}" already belongs to a different target or contract (${persisted.handoffId}).`,
        );
      }
      return await this.attachHandoff({
        handoffId: persisted.handoffId,
        waitBudgetMs: params.waitBudgetMs,
      });
    }

    const promise = (async (): Promise<HandoffResultEnvelopeV2> => {
      const { summary, transcriptPath } = readAntigravityDesktopSession(
        target,
        params.existingSession,
      );
      if (!summary.canSend || !transcriptPath) {
        throw new BridgeError(
          "TARGET_UNAVAILABLE",
          `Cannot send to Antigravity Desktop chat "${summary.title}" (${summary.conversationId}): ${summary.sendBlockedReason ?? "not ready"}. Zero messages were sent.`,
          `Verify "${summary.title}" (${summary.conversationId}) is open, uniquely titled, idle with zero pending undelivered messages, and that the clawhandoff-antigravity bridge sidecar is running.`,
        );
      }

      const source = envelope.gitContext;
      const immutable = envelope.mode === "publish_unchanged" || envelope.mode === "verify_only";
      const expectedTreeSha =
        source.expectedTreeSha ??
        (immutable && source.pinnedSourceCommitSha
          ? await this.resolveSourceTree(source, source.pinnedSourceCommitSha)
          : undefined);
      const envelopeWithTree: HandoffEnvelopeV2 = {
        ...envelope,
        gitContext: {
          ...envelope.gitContext,
          ...(expectedTreeSha ? { expectedTreeSha } : {}),
        },
      };

      const handoffId = `hoff_${randomUUID()}`;
      const turnId = `turn_${randomUUID()}`;
      const idempotencyKey = `idem_${randomUUID()}`;
      const now = new Date().toISOString();
      const promptText = compileInitialHandoffPrompt({
        handoffId,
        turnId,
        envelope: envelopeWithTree,
      });
      const remoteSessionKey = `antigravity-desktop:${summary.conversationId}`;

      const sessionRecord: SessionRecord = {
        handoffId,
        requestId,
        workspaceId: envelopeWithTree.workspaceId,
        targetId: params.targetId,
        title: envelopeWithTree.title,
        mode: envelopeWithTree.mode,
        publisherOwner: envelopeWithTree.publisherOwner,
        repoId: envelopeWithTree.gitContext.repoId,
        localRepoPath: envelopeWithTree.gitContext.localRepoPath,
        remoteUrlOrPath: envelopeWithTree.gitContext.remoteUrlOrPath,
        pinnedBaseCommitSha: envelopeWithTree.gitContext.pinnedBaseCommitSha,
        pinnedSourceCommitSha: envelopeWithTree.gitContext.pinnedSourceCommitSha,
        sourceRemoteRef: envelopeWithTree.gitContext.sourceRemoteRef,
        expectedTreeSha,
        lockedPaths: envelopeWithTree.gitContext.lockedPaths ?? [],
        envelope: envelopeWithTree,
        remoteSessionKey,
        remoteSessionId: summary.conversationId,
        targetFingerprint: targetFp,
        requestFingerprint: reqFp,
        existingSession: {
          sessionId: summary.conversationId,
          title: summary.title,
          ...(summary.cwd ? { expectedCwd: summary.cwd } : {}),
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
            now,
          },
        });
      } catch (err) {
        const winner = this.store.getSessionByRequestId(requestId);
        if (winner) {
          if (winner.targetId !== params.targetId || winner.requestFingerprint !== reqFp) {
            throw new BridgeError(
              "INVALID_CONTRACT_CONFLICT",
              `requestId "${requestId}" already belongs to a different target or contract (${winner.handoffId}).`,
            );
          }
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
    })();

    this.inFlightAntigravityStarts.set(requestId, {
      targetId: params.targetId,
      requestFingerprint: reqFp,
      promise,
    });
    try {
      return await promise;
    } finally {
      if (this.inFlightAntigravityStarts.get(requestId)?.promise === promise) {
        this.inFlightAntigravityStarts.delete(requestId);
      }
    }
  }

  /** Read one consistent local snapshot without contacting the target, Git, or GitHub. */
  inspectHandoff(params: { handoffId: string; expectedTurnId?: string }): HandoffResultEnvelopeV2 {
    return this.store.withTransaction(() => {
      const session = this.requireSession(params.handoffId);
      const turn = this.requireLatestTurn(params.handoffId, params.expectedTurnId);
      const result = this.buildEnvelopeFromRecords(session, turn);
      const evidence = this.foreground.read(session, turn);
      if (evidence) result.foregroundEvidence = evidence;
      if (session.mode !== "produce_artifact") return result;
      const artifactTurnId = turn.kind === "commit_artifact"
        ? parseArtifactCommitRecord(turn.createParamsJson)?.artifactTurnId
        : turn.turnId;
      const artifact = this.findProducedArtifact(params.handoffId, artifactTurnId);
      return artifact ? { ...result, artifactText: artifact.text } : result;
    }, "read");
  }

  /**
   * What a tool result carries for a routine call: artifact modes leave out the raw reply, which can
   * hold the whole artifact. inspectHandoff returns it in full.
   */
  withoutRawArtifactReply(result: HandoffResultEnvelopeV2): HandoffResultEnvelopeV2 {
    if (!isArtifactMode(this.requireSession(result.handoffId).mode)) return result;
    const { rawReplyText: _omitted, ...rest } = result;
    return rest;
  }

  /** Re-extracts a settled producer turn's artifact and checks it against the recorded digest. */
  private findProducedArtifact(handoffId: string, turnId?: string): ProducedArtifact | undefined {
    const turn = this.store.listTurns(handoffId).find((item) => item.turnId === turnId);
    if (turn?.dispatchState !== "settled" || !turn.rawReplyText || !turn.observed?.artifact) return undefined;
    const extracted = extractTurnArtifact(turn.rawReplyText, turn.turnId);
    return extracted.ok && extracted.sha256 === turn.observed.artifact.sha256 ? extracted : undefined;
  }

  /** Loads the exact artifact a review names, and holds the review to the producer's own contract. */
  private requireReviewSubject(envelope: HandoffEnvelopeV2): ProducedArtifact {
    const reviewOf = envelope.reviewOf!;
    const producer = this.store.getSession(reviewOf.handoffId);
    const artifact = producer?.mode === "produce_artifact"
      ? this.findProducedArtifact(reviewOf.handoffId, reviewOf.turnId)
      : undefined;
    if (!producer || artifact?.sha256 !== reviewOf.artifactSha256) {
      throw new BridgeError(
        "INVALID_CONTRACT_CONFLICT",
        "reviewOf must name a settled produce_artifact turn and the exact observed.artifact.sha256 recorded for it.",
      );
    }
    if (
      envelope.outcome !== producer.envelope.outcome ||
      JSON.stringify(envelope.acceptanceCriteria) !== JSON.stringify(producer.envelope.acceptanceCriteria)
    ) {
      throw new BridgeError(
        "INVALID_CONTRACT_CONFLICT",
        "A review must use the producer handoff's exact outcome and acceptanceCriteria.",
      );
    }
    return artifact;
  }

  /**
   * Checks everything an approval depends on. Runs before staging and again inside the write
   * transaction that records the commit.
   */
  private requireCommittable(params: {
    handoffId: string;
    expectedTurnId: string;
    expectedSha256: string;
    reviewHandoffId?: string;
  }): { session: SessionRecord; delivery: ArtifactDeliveryContract; artifact: ProducedArtifact; nextTurnNumber: number } {
    const session = this.requireSession(params.handoffId);
    const delivery = session.envelope.delivery;
    if (session.mode !== "produce_artifact" || !delivery) {
      throw new BridgeError("INVALID_CONTRACT_CONFLICT", "Only a produce_artifact handoff can be committed.");
    }
    const turns = this.store.listTurns(params.handoffId);
    const nextTurnNumber = (turns.at(-1)?.turnNumber ?? 0) + 1;
    if (turns.at(-1) && isUncertainCommit(turns.at(-1)!)) {
      throw new BridgeError(
        "RECONCILIATION_UNCERTAIN",
        "An earlier commit of this artifact was interrupted. Call bridge_handoff_attach to reconcile it first.",
      );
    }
    while (
      turns.at(-1)?.kind === "commit_artifact" &&
      turns.at(-1)!.dispatchState === "failed" &&
      parseArtifactCommitRecord(turns.at(-1)!.createParamsJson)?.artifactTurnId === params.expectedTurnId
    ) turns.pop();
    if (turns.at(-1)?.turnId !== params.expectedTurnId || turns.at(-1)!.dispatchState !== "settled") {
      throw new BridgeError(
        "INVALID_CONTRACT_CONFLICT",
        "expectedTurnId is not this handoff's latest settled producer turn. Inspect the handoff again.",
      );
    }
    const artifact = this.findProducedArtifact(params.handoffId, params.expectedTurnId);
    if (artifact?.sha256 !== params.expectedSha256) {
      throw new BridgeError("CONTRACT_VIOLATION", "The stored artifact of this turn does not have expectedSha256.");
    }
    if (this.store.hasReviseVerdict(params.handoffId, params.expectedSha256)) {
      throw new BridgeError(
        "CONTRACT_VIOLATION",
        "A review returned REVISE for this digest, which vetoes it permanently.",
        "Send the defects to the producer with bridge_handoff_continue and review the new artifact.",
      );
    }
    if (delivery.requireReview || params.reviewHandoffId) {
      const review = params.reviewHandoffId ? this.store.getSession(params.reviewHandoffId) : undefined;
      const reviewTurn = review && this.store.getLatestTurn(review.handoffId);
      const reviewOf = review?.envelope.reviewOf;
      if (
        review?.mode !== "review_artifact" ||
        reviewOf?.handoffId !== params.handoffId ||
        reviewOf.turnId !== params.expectedTurnId ||
        reviewOf.artifactSha256 !== params.expectedSha256 ||
        reviewTurn?.dispatchState !== "settled" ||
        !isAttestedReviewPass(reviewTurn.reported, reviewTurn.observed)
      ) {
        throw new BridgeError(
          "CONTRACT_VIOLATION",
          "This commit needs a reviewHandoffId whose settled, toolless review returned PASS without blockers for this exact turn and digest.",
        );
      }
    }
    return { session, delivery, artifact, nextTurnNumber };
  }

  private commitDirective(session: SessionRecord, observed: ObservedResult): OrchestratorDirective {
    return evaluateOrchestratorDirective({
      mode: session.mode,
      lifecycleStatus: "settled",
      publisherOwner: session.publisherOwner,
      priorSameBlockerStreak: 0,
      observed,
    }).directive;
  }

  /** Records how a file commit ended. Call inside withTransaction. */
  private finishFileCommit(
    session: SessionRecord,
    turnId: string,
    record: FileCommitRecord,
    outcome: "settled" | "failed" | "uncertain",
    errorText?: string,
  ): void {
    const observed = commitObserved(
      outcome === "uncertain" ? undefined : fileDelivery(record, outcome === "settled" ? "committed" : "not_committed"),
      errorText,
    );
    this.store.updateArtifactCommitTurn({
      handoffId: session.handoffId,
      turnId,
      dispatchState: outcome,
      createParamsJson: JSON.stringify(record),
      observed,
      directive: outcome === "settled"
        ? this.commitDirective(session, observed)
        : { action: "ESCALATE_TO_HUMAN", reason: errorText ?? "The artifact was not committed.", remainingTurnBudget: null },
      errorText,
      now: new Date().toISOString(),
    });
  }

  /** The stored result of a settled commit. A sealed approval is the only one that returns the text. */
  private commitReceipt(handoffId: string, replayed: boolean): HandoffResultEnvelopeV2 {
    const turn = this.requireLatestTurn(handoffId);
    const result = this.buildEnvelopeFromRecords(this.requireSession(handoffId), turn);
    const delivery = result.observed.delivery;
    const artifact = delivery?.kind === "sealed_only"
      ? this.findProducedArtifact(handoffId, parseArtifactCommitRecord(turn.createParamsJson)?.artifactTurnId)
      : undefined;
    return {
      ...result,
      ...(artifact ? { artifactText: artifact.text } : {}),
      ...(replayed && delivery
        ? { observed: { ...result.observed, delivery: { ...delivery, replayed: true } } }
        : {}),
    };
  }

  /**
   * Approves one exact artifact. For file delivery it also creates the file, never replacing an
   * existing one. Runs without awaiting, so no other call in this process can interleave.
   */
  async commitArtifact(params: {
    handoffId: string;
    expectedTurnId: string;
    expectedSha256: string;
    reviewHandoffId?: string;
  }): Promise<HandoffResultEnvelopeV2> {
    params = { ...params, expectedSha256: params.expectedSha256.toLowerCase() };
    if (this.inFlightMutations.has(params.handoffId)) {
      throw new BridgeError("BUSY_ACTIVE_TURN", `Handoff "${params.handoffId}" already has an operation in flight.`);
    }
    this.requireSession(params.handoffId);
    const latest = this.requireLatestTurn(params.handoffId);
    if (latest.kind === "commit_artifact" && latest.dispatchState === "settled") {
      const committed = parseArtifactCommitRecord(latest.createParamsJson);
      if (
        committed?.artifactTurnId !== params.expectedTurnId ||
        committed.expectedSha256 !== params.expectedSha256
      ) {
        throw new BridgeError("INVALID_CONTRACT_CONFLICT", "This handoff already committed a different artifact.");
      }
      if ("tempPath" in committed) removeStagedFile(committed);
      return this.commitReceipt(params.handoffId, true);
    }

    const { delivery, artifact } = this.requireCommittable(params);
    const commitTurnId = `turn_${randomUUID()}`;
    const approved = {
      kind: "artifact_commit" as const,
      artifactTurnId: params.expectedTurnId,
      expectedSha256: params.expectedSha256,
      bytes: artifact.bytes,
      ...(params.reviewHandoffId ? { reviewHandoffId: params.reviewHandoffId } : {}),
    };
    const insert = (
      dispatchState: "settled" | "uncertain",
      record: ArtifactCommitRecord,
      observed: ObservedResult,
      note?: string,
    ) => {
      const { session, nextTurnNumber } = this.requireCommittable(params);
      this.store.insertArtifactCommitTurn({
        handoffId: params.handoffId,
        turnId: commitTurnId,
        turnNumber: nextTurnNumber,
        dispatchState,
        createParamsJson: JSON.stringify(record),
        observed,
        directive: note
          ? { action: "ESCALATE_TO_HUMAN", reason: note, remainingTurnBudget: null }
          : this.commitDirective(session, observed),
        errorText: note,
        now: new Date().toISOString(),
      });
    };

    if (delivery.kind === "sealed_only") {
      const observed = commitObserved({
        kind: "sealed_only",
        state: "approved",
        purpose: delivery.purpose,
        sha256: artifact.sha256,
        bytes: artifact.bytes,
      });
      this.store.withTransaction(() => insert("settled", { ...approved, purpose: delivery.purpose }, observed));
      return this.commitReceipt(params.handoffId, false);
    }

    const root = resolveDeliveryRoot(delivery.rootId, this.config.deliveryRoots, this.protectedPaths());
    const destination = resolveDeliveryDestination(root, delivery.path);
    const staged = stageArtifactFile(destination.destinationPath, artifact.text);
    const record: FileCommitRecord = {
      ...approved,
      ...destination,
      ...staged,
      rootId: delivery.rootId,
      relativePath: delivery.path,
    };
    // Transaction A records the intent, so a crash after this point is always reconcilable.
    try {
      const note = "The file commit was interrupted. Call bridge_handoff_attach to reconcile it from the files on disk.";
      this.store.withTransaction(() => insert("uncertain", record, commitObserved(undefined, note), note));
    } catch (err) {
      removeStagedFile(staged);
      throw err;
    }
    // Transaction B links, verifies and settles. If it cannot commit, the temp file stays for recovery.
    let failure: unknown;
    this.store.withTransaction(() => {
      const session = this.requireSession(params.handoffId);
      const current = this.requireLatestTurn(params.handoffId);
      if (current.turnId !== commitTurnId || !isUncertainCommit(current)) {
        throw new BridgeError("RECONCILIATION_UNCERTAIN", "Another process reconciled this commit. Attach to check its state.");
      }
      try {
        linkStagedArtifact(root, record);
      } catch (err) {
        if (err instanceof BridgeError && err.code === "RECONCILIATION_UNCERTAIN") throw err;
        failure = err;
      }
      if (failure) {
        this.finishFileCommit(session, commitTurnId, record, "failed", failure instanceof Error ? failure.message : String(failure));
      } else {
        this.finishFileCommit(session, commitTurnId, record, "settled");
      }
    });
    removeStagedFile(staged);
    if (failure) throw failure;
    return this.commitReceipt(params.handoffId, false);
  }

  /** Resolves an interrupted file commit from what is on disk. Never links or resends anything. */
  private recoverArtifactCommit(handoffId: string): HandoffResultEnvelopeV2 {
    let staged: FileCommitRecord | undefined;
    this.store.withTransaction(() => {
      const session = this.requireSession(handoffId);
      const turn = this.requireLatestTurn(handoffId);
      const record = parseArtifactCommitRecord(turn.createParamsJson);
      if (!isUncertainCommit(turn) || !record || !("tempPath" in record)) return;
      const outcome = classifyInterruptedCommit(record);
      if (outcome === "uncertain") {
        this.finishFileCommit(
          session,
          turn.turnId,
          { ...record, recoveryEscalatedAt: record.recoveryEscalatedAt ?? new Date().toISOString() },
          outcome,
          `Cannot tell whether the interrupted commit delivered the approved file. Inspect "${record.destinationPath}" and "${record.tempPath}". Then attach again, or close the turn with bridge_handoff_reconcile.`,
        );
        return;
      }
      staged = record;
      this.finishFileCommit(
        session,
        turn.turnId,
        record,
        outcome,
        outcome === "failed" ? "The interrupted commit never created its destination file. It is safe to commit again." : undefined,
      );
    });
    if (staged) removeStagedFile(staged);
    return this.buildEnvelopeFromRecords(this.requireSession(handoffId), this.requireLatestTurn(handoffId));
  }

  /** Until attach has examined an interrupted commit, closing it could hide a delivered file. */
  private requireRecoveredCommit(turn: TurnRecord): void {
    if (!isUncertainCommit(turn)) return;
    const record = parseArtifactCommitRecord(turn.createParamsJson);
    if (record && "tempPath" in record && record.recoveryEscalatedAt) return;
    throw new BridgeError(
      "RECONCILIATION_UNCERTAIN",
      "This artifact commit was interrupted and has not been reconciled. Call bridge_handoff_attach first.",
    );
  }

  private refuseArtifactMode(session: SessionRecord, operation: string): void {
    if (isArtifactMode(session.mode)) {
      throw new BridgeError("INVALID_CONTRACT_CONFLICT", `${operation} does not apply to mode "${session.mode}".`);
    }
  }

  /** Unlike attach, a retry can never issue a prompt or operate on a replacement turn. */
  async retryVerification(params: { handoffId: string; turnId: string }): Promise<HandoffResultEnvelopeV2> {
    const session = this.requireSession(params.handoffId);
    this.refuseArtifactMode(session, "Git and pull request verification");
    const turn = this.requireLatestTurn(params.handoffId);
    if (turn.turnId !== params.turnId) {
      throw new BridgeError("INVALID_CONTRACT_CONFLICT", "The selected verification belongs to an earlier turn.");
    }
    if (!hasPendingReply(turn)) {
      if (turn.dispatchState === "settled" && turn.rawReplyText) return this.reportForeground(this.buildEnvelopeFromRecords(session, turn));
      throw new BridgeError("INVALID_INPUT", "This turn has no reply awaiting verification.");
    }
    if (this.inFlightMutations.has(params.handoffId)) {
      throw new BridgeError("BUSY_ACTIVE_TURN", "This handoff is already being processed.");
    }
    this.inFlightMutations.add(params.handoffId);
    try {
      return await this.reportForeground(await this.verifyCheckpoint(session, turn));
    } finally {
      this.inFlightMutations.delete(params.handoffId);
    }
  }

  private async reportForeground(result: HandoffResultEnvelopeV2, started = false): Promise<HandoffResultEnvelopeV2> {
    const session = this.requireSession(result.handoffId);
    const kind = this.sessionTransport(session);
    if (kind !== "desktop" && kind !== "antigravity-desktop") return result;
    const turn = this.requireLatestTurn(result.handoffId, result.turnId);
    return this.foreground.report(session, turn, result, started);
  }

  async attachHandoff(params: {
    handoffId: string;
    expectedTurnId?: string;
    waitBudgetMs?: number;
  }): Promise<HandoffResultEnvelopeV2> {
    const session = this.requireSession(params.handoffId);
    const latestTurn = this.requireLatestTurn(params.handoffId, params.expectedTurnId);

    if (latestTurn.dispatchState === "aborted") return this.reportForeground(this.buildEnvelopeFromRecords(session, latestTurn));
    if (
      (latestTurn.dispatchState === "settled" ||
        latestTurn.dispatchState === "failed") &&
      latestTurn.observed &&
      latestTurn.directive
    ) {
      if (latestTurn.kind === "commit_artifact") {
        const committed = parseArtifactCommitRecord(latestTurn.createParamsJson);
        if (committed && "tempPath" in committed) removeStagedFile(committed);
      }
      return this.reportForeground(this.buildEnvelopeFromRecords(session, latestTurn));
    }

    if (this.inFlightMutations.has(params.handoffId)) {
      throw new BridgeError(
        "BUSY_ACTIVE_TURN",
        `Another operation is currently reconciling or dispatching handoff "${params.handoffId}".`,
      );
    }

    if (isUncertainCommit(latestTurn)) return this.recoverArtifactCommit(params.handoffId);

    this.inFlightMutations.add(params.handoffId);
    try {
      if (hasPendingReply(latestTurn)) return await this.reportForeground(await this.verifyCheckpoint(session, latestTurn));
      const target = this.targetForSession(session);
      const waitBudgetMs = params.waitBudgetMs ?? this.config.defaultWaitBudgetMs ?? 30_000;
      const arm = (target.transport === "desktop" || target.transport === "antigravity-desktop")
        && target.observeForeground === true && latestTurn.dispatchState === "prepared";
      const host = arm
        ? { ...this.transportHost, claimObservedDispatch: await this.foreground.prepare(session, latestTurn) }
        : this.transportHost;
      const result = await this.adapterForTarget(target).attachTurn(session, latestTurn, target, waitBudgetMs, host);
      return await this.reportForeground(result, arm);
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
      if (session.envelope.requestedCapabilities.receiverWriteRoots && params.updatedLocalRepoPath) {
        this.requireWriteScope(target, {
          ...session.envelope,
          gitContext: {
            ...session.envelope.gitContext,
            localRepoPath: params.updatedLocalRepoPath,
          },
        });
      }
      const latestTurn = this.requireLatestTurn(params.handoffId);

      if (session.mode === "review_artifact") {
        throw new BridgeError(
          "INVALID_CONTRACT_CONFLICT",
          "A review is independent and single-turn. Start a new review_artifact handoff instead.",
        );
      }
      if (
        latestTurn.kind === "commit_artifact" &&
        (latestTurn.dispatchState === "settled" || latestTurn.dispatchState === "uncertain")
      ) {
        throw new BridgeError(
          "INVALID_CONTRACT_CONFLICT",
          latestTurn.dispatchState === "settled"
            ? "This handoff's artifact is committed. Start a new handoff for further work."
            : "This handoff has an interrupted artifact commit. Call bridge_handoff_attach to reconcile it first.",
        );
      }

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
      // The follow-up prompt of an artifact producer must name its own turn.
      const turnId = `turn_${randomUUID()}`;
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
          ...(session.mode === "produce_artifact" ? { artifactTurnId: turnId } : {}),
          turnNumber: nextTurnNumber,
          message: params.message,
          updatedSourceCommitSha: params.updatedSourceCommitSha?.toLowerCase(),
          updatedSourceRemoteRef: params.updatedSourceRemoteRef,
          updatedExpectedTreeSha: params.updatedExpectedTreeSha?.toLowerCase(),
          evidenceRefs: params.evidenceRefs,
        });
      }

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
    return this.gitArtifactVerifier.verifiedHead(session, observed);
  }

  private async observeCandidate(
    session: SessionRecord,
    candidateRef?: string,
    reported?: ReportedResult,
    options: { remoteSource?: string; requireWorktreeCandidate?: boolean; preferPullRequestHead?: boolean } = {},
  ): Promise<ObservedResult> {
    return await this.gitArtifactVerifier.verify({
      session,
      candidateRef,
      reported,
      ...options,
    });
  }

  async verifyGit(params: {
    handoffId: string;
    candidateRef: string;
    remoteUrlOrPath?: string;
  }): Promise<HandoffResultEnvelopeV2> {
    const session = this.requireSession(params.handoffId);
    this.refuseArtifactMode(session, "Git verification");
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
      return this.reportForeground(this.buildEnvelopeFromRecords(session, turn));
    }
    this.requireRecoveredCommit(turn);
    const recordedTransport = this.sessionTransport(session);
    if (hasPendingReply(turn) && !params.localOnly) {
      throw new BridgeError("INVALID_CONTRACT_CONFLICT", "The target already replied. Retry verification of the saved reply.");
    }
    // Local-only abandonment never touches Chrome or remote processes, even if the operator changed the target URL.
    if (params.localOnly || isUncertainCommit(turn) || (recordedTransport !== "gateway" && turn.dispatchState === "prepared")) {
      if (recordedTransport === "gateway") {
        throw new BridgeError("INVALID_INPUT", "localOnly applies to non-Gateway handoffs or existing browser chats.");
      }
      if (!this.store.markAborted(session.handoffId, turn.turnId, params.reason ?? `Local ${recordedTransport} handoff closed.`,
        new Date().toISOString(), turn.dispatchState, Boolean(params.localOnly && hasPendingReply(turn)))) {
        throw new BridgeError("BUSY_ACTIVE_TURN", "The turn changed while closing the handoff. Attach to check its current state.");
      }
      return this.reportForeground(this.buildEnvelopeFromRecords(this.requireSession(session.handoffId), this.requireLatestTurn(session.handoffId)));
    }
    const target = this.targetForSession(session);
    return this.reportForeground(await this.adapterForTarget(target).abortTurn(
      session,
      turn,
      target,
      { reason: params.reason },
      this.transportHost,
    ));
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
    this.requireRecoveredCommit(selected);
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
    a2aObserved?: A2AObservedExtensionResult;
    claudeCliObserved?: ClaudeCliObservedResult;
    antigravityDesktopObserved?: AntigravityDesktopObservedResult;
    deliveryDiagnosis?: DeliveryDiagnosis;
  }): Promise<HandoffResultEnvelopeV2> {
    const {
      session,
      turn,
      runFailedError,
      a2aInputRequired,
      a2aObserved,
      claudeCliObserved,
      antigravityDesktopObserved,
      deliveryDiagnosis,
    } = params;
    const rawReply =
      params.terminalReplyText?.trim()
        ? params.terminalReplyText
        : a2aInputRequired
          ? "Remote A2A agent requested additional input (TASK_STATE_INPUT_REQUIRED)."
          : undefined;
    const now = new Date().toISOString();
    const pubLedger = this.store.getPublicationLedger(session.handoffId);

    if (runFailedError) {
      const prCheck = isArtifactMode(session.mode)
        ? { prState: "none" as const, prUrl: undefined }
        : await this.githubReconciler.reconcilePullRequest({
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
        ...(a2aObserved ? { a2a: a2aObserved } : {}),
        ...(claudeCliObserved ? { claudeCli: claudeCliObserved } : {}),
        ...(antigravityDesktopObserved ? { antigravityDesktop: antigravityDesktopObserved } : {}),
        ...(deliveryDiagnosis ? { deliveryDiagnosis } : {}),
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
    if (isArtifactMode(session.mode)) {
      return this.settleArtifactReply(session, turn, rawReply, claudeCliObserved);
    }
    const reported = parseReportedResult(rawReply, this.sessionTransport(session), {
      a2aInputRequired,
    });

    this.store.checkpointReply(turn, rawReply, reported, now);
    const saved = this.requireLatestTurn(session.handoffId);
    if (saved.turnId !== turn.turnId || !hasPendingReply(saved)) {
      return this.inspectHandoff({ handoffId: session.handoffId, expectedTurnId: turn.turnId });
    }
    return await this.verifyCheckpoint(session, saved, {
      a2aObserved,
      claudeCliObserved,
      antigravityDesktopObserved,
      deliveryDiagnosis,
    });
  }

  /**
   * Settles an artifact-mode reply in one write. Nothing about it needs Git, GitHub or the network,
   * so it has no pending verification state in which its tool attestation could be lost.
   */
  private settleArtifactReply(
    session: SessionRecord,
    turn: TurnRecord,
    rawReply: string,
    claudeCli?: ClaudeCliObservedResult,
  ): HandoffResultEnvelopeV2 {
    const extraction = session.mode === "produce_artifact"
      ? extractTurnArtifact(rawReply, turn.turnId)
      : undefined;
    const reported = extraction ? parseProducerResult(extraction) : parseReviewResult(rawReply);
    const observed: ObservedResult = {
      reachableRefVerified: false,
      reconciledPrState: "none",
      ...(claudeCli ? { claudeCli } : {}),
      ...(extraction?.ok ? { artifact: { sha256: extraction.sha256, bytes: extraction.bytes } } : {}),
    };
    const evaluated = evaluateOrchestratorDirective({
      mode: session.mode,
      lifecycleStatus: "settled",
      publisherOwner: session.publisherOwner,
      priorSameBlockerStreak: session.sameBlockerStreak,
      priorBlockerFingerprint: session.lastBlockerFingerprint,
      evidenceSourceRefs: session.envelope.priorEvidence.map((item) => item.sourceRef),
      reported,
      observed,
      artifactReviewRequired: requiresReview(session),
    });
    this.store.settleTurn({
      handoffId: session.handoffId,
      turnId: turn.turnId,
      lifecycleStatus: "settled",
      dispatchState: "settled",
      rawReplyText: rawReply,
      reported,
      observed,
      directive: evaluated.directive,
      sameBlockerStreak: evaluated.sameBlockerStreak,
      lastBlockerFingerprint: evaluated.blockerFingerprint,
      now: new Date().toISOString(),
    });
    return this.buildEnvelopeFromRecords(
      this.requireSession(session.handoffId),
      this.requireLatestTurn(session.handoffId),
    );
  }

  private async verifyCheckpoint(
    session: SessionRecord,
    turn: TurnRecord & { rawReplyText: string; reported: ReportedResult },
    extras?: {
      a2aObserved?: A2AObservedExtensionResult;
      claudeCliObserved?: ClaudeCliObservedResult;
      antigravityDesktopObserved?: AntigravityDesktopObservedResult;
      deliveryDiagnosis?: DeliveryDiagnosis;
    },
  ): Promise<HandoffResultEnvelopeV2> {
    const reported = turn.reported;
    const pubLedger = this.store.getPublicationLedger(session.handoffId);
    const localCandidateSha = session.publisherOwner === "remote_gated" && !session.envelope.requestedCapabilities.allowBranchPush &&
      this.resolveExecutionCwd(session) ? reported.candidateCommitSha : undefined;
    const candidateRef = reported.candidateRef ?? localCandidateSha ?? session.sourceRemoteRef ??
      (session.mode === "verify_only" && session.publisherOwner === "none" ? session.pinnedSourceCommitSha : undefined);
    let observed: ObservedResult;
    try {
      observed = await this.observeCandidate(session, candidateRef, reported);
      if (extras?.a2aObserved) {
        observed = { ...observed, a2a: extras.a2aObserved };
      }
      if (extras?.claudeCliObserved) {
        observed = { ...observed, claudeCli: extras.claudeCliObserved };
      }
      if (extras?.antigravityDesktopObserved) {
        observed = { ...observed, antigravityDesktop: extras.antigravityDesktopObserved };
      }
      if (extras?.deliveryDiagnosis) {
        observed = { ...observed, deliveryDiagnosis: extras.deliveryDiagnosis };
      }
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
    const baseObserved: ObservedResult = turn.observed ?? {
      reachableRefVerified: false,
      reconciledPrState: verificationPending && pubLedger.prState === "none" ? "unknown" : pubLedger.prState,
      reconciledPrUrl: pubLedger.prUrl,
      ...(turn.errorText ? { verificationNotes: [turn.errorText] } : {}),
    };
    const observed: ObservedResult =
      override?.deliveryDiagnosis && !baseObserved.deliveryDiagnosis
        ? { ...baseObserved, deliveryDiagnosis: override.deliveryDiagnosis }
        : baseObserved;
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
        artifactReviewRequired: requiresReview(session),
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
