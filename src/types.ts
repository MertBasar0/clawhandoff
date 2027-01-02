import type { BrowserCondition } from "./browser-health.js";
import type {
  ClaudeDesignContract,
  ClaudeDesignObservedResult,
  ClaudeDesktopTargetConfig,
  ExistingSessionBinding,
} from "./claude-design-types.js";

export type BridgeErrorCode =
  | "INVALID_CONTRACT_CONFLICT"
  | "INVALID_INPUT"
  | "AUTH_LOGIN_REQUIRED"
  | "TARGET_UNAVAILABLE"
  | "HANDOFF_NOT_FOUND"
  | "BUSY_ACTIVE_TURN"
  | "CONTRACT_VIOLATION"
  | "PUBLISH_GATE_BLOCKED"
  | "GIT_VERIFICATION_FAILED"
  | "RECONCILIATION_UNCERTAIN"
  | "ARTIFACT_DESTINATION_EXISTS"
  /** @deprecated Older bridges could emit this error when continuing a handoff. */
  | "AUTONOMOUS_BUDGET_EXHAUSTED";

export class BridgeError extends Error {
  public readonly code: BridgeErrorCode;
  public readonly remediation?: string;

  constructor(code: BridgeErrorCode, message: string, remediation?: string) {
    super(message);
    this.name = "BridgeError";
    this.code = code;
    this.remediation = remediation;
  }
}

export type HandoffMode =
  | "investigate"
  | "implement"
  | "verify_only"
  | "publish_unchanged"
  /** Opt-in: return exact bytes for approval instead of editing files. */
  | "produce_artifact"
  /** Opt-in: judge a produced artifact in a session with no tools. */
  | "review_artifact";

export type PublisherOwner = "none" | "local" | "remote_gated";

export type LifecycleStatus =
  | "running"
  | "settled"
  | "uncertain"
  | "aborted"
  | "failed";

export type TurnKind = "initial" | "continue" | "authorize_publish" | "commit_artifact";

export type DispatchState =
  | "prepared"
  | "dispatch_pending"
  | "dispatched"
  | "settled"
  | "uncertain"
  | "aborted"
  | "failed";

export type ReconciledPrState = "none" | "open_verified" | "uncertain_in_flight";

export type TargetTransport =
  | "gateway"
  | "browser"
  | "a2a"
  | "codex"
  | "acp"
  | "acpx"
  | "desktop"
  | "claude-cli"
  | "antigravity-desktop";

export interface GatewayTargetConfig {
  transport?: "gateway";
  targetId: string;
  /** Public HTTPS or WS/WSS origin of the OpenClaw Gateway */
  url: string;
  authMode: "edge-cloudflare" | "direct-token" | "existing-profile";
  agentId: string;
  projectId?: string;
  cliPath?: string;
  cloudflaredPath?: string;
  tokenEnvVar?: string;
  profileDir?: string;
  rpcTimeoutMs?: number;
}

export interface BrowserTargetConfig {
  transport: "browser";
  targetId: string;
  agentId: string;
  sessionUrl: string;
  /** Control UI mount for resolving ambiguous session URLs; use "/" for the root. */
  basePath?: string;
  browserMcp: { command: string; args: string[] };
  /** How long a turn may show no visible progress before the bridge acts, and how often it may nudge. */
  recovery?: {
    /** Idle chat with no answer to the request (default 3 minutes). Then the bridge nudges. */
    idleStallMs?: number;
    /** Chat still marked busy with nothing changing (default 20 minutes). Then the turn needs the operator. */
    busyStallMs?: number;
    /** Bridge nudges per turn after a failed or stalled reply (default 2). */
    maxNudges?: number;
  };
}

export interface A2AExtensionDeclaration {
  uri: string;
  description?: string;
  required?: boolean;
  params?: Record<string, unknown>;
}

export interface A2AVerifiedArtifactRecord {
  name?: string;
  sha256?: string;
  uri?: string;
  mimeType?: string;
  status?: string;
  metadata?: Record<string, unknown>;
}

export interface A2AObservedExtensionResult {
  protocolVersion: "1.0" | "0.3";
  transportMode: "sse" | "poll";
  requestedExtensions: string[];
  activatedExtensions: string[];
  verifiedHandoffExtensionActive: boolean;
  verifiedArtifacts?: A2AVerifiedArtifactRecord[];
}

export interface DeliveryDiagnosis {
  phase: "pre_send" | "in_flight" | "post_send";
  sent: "no" | "unknown" | "yes";
  category:
    | "auth"
    | "permission"
    | "contract"
    | "network"
    | "timeout"
    | "provider_busy"
    | "provider_error";
  retrySafe: boolean;
  summary: string;
  remediation?: string;
}

export interface A2ATargetConfig {
  transport: "a2a";
  targetId: string;
  /** HTTP or HTTPS base URL or JSON-RPC endpoint of the A2A agent. */
  url: string;
  /** Optional relative Agent Card discovery path (defaults to /.well-known/agent-card.json with /.well-known/agent.json fallback). */
  agentCardPath?: string;
  /** A2A wire binding version ("auto" inspects the Agent Card). */
  protocolVersion?: "auto" | "1.0" | "0.3";
  /** Long-running task observation mode ("auto" uses SSE when the Agent Card advertises capabilities.streaming=true, else polling). */
  streaming?: "auto" | "sse" | "poll";
  /** Optional A2A extension URIs requested via A2A-Extensions (v1.0) / X-A2A-Extensions (v0.3). */
  requestedExtensions?: string[];
  /** Mandatory A2A extension URIs; fail closed with CONTRACT_VIOLATION if the server does not activate every listed URI. */
  requiredExtensions?: string[];
  /** Environment variable holding the Bearer token or API key secret. */
  authTokenEnvVar?: string;
  /** Custom header name when authTokenEnvVar carries an API key instead of Authorization: Bearer. */
  authHeaderName?: string;
  /** Static non-secret HTTP headers sent on card discovery and JSON-RPC requests. */
  headers?: Record<string, string>;
  rpcTimeoutMs?: number;
}

export interface CodexTargetConfig {
  transport: "codex";
  targetId: string;
  /** Executable used to launch Codex app-server (defaults to "codex"). */
  command?: string;
  /** Arguments passed to launch stdio app-server (defaults to ["app-server", "--stdio"]). */
  args?: string[];
  /** Default working directory when no isolated worktree or localRepoPath is active. */
  cwd?: string;
  model?: string;
  effort?: "none" | "minimal" | "low" | "medium" | "high" | "xhigh";
  approvalPolicy?: "untrusted" | "on-failure" | "on-request" | "never";
  sandbox?: "read-only" | "workspace-write" | "danger-full-access";
  rpcTimeoutMs?: number;
}

export interface AcpTargetConfig {
  transport: "acp";
  targetId: string;
  /** Built-in ACP agent preset (e.g. "claude", "gemini", "cursor", "copilot", "opencode", "pi", "kimi"). */
  agent?: string;
  /** Custom ACP stdio server executable (provide agent, command, or both). */
  command?: string;
  args?: string[];
  cwd?: string;
  model?: string;
  modeId?: string;
  /** Only the offline, OS-confined local ACP process can accept a matching scoped task. */
  receiverWriteRoots?: string[];
  permissionMode?: "approve-all" | "approve-reads" | "deny-all";
  rpcTimeoutMs?: number;
}

export interface AcpxTargetConfig {
  transport: "acpx";
  targetId: string;
  /** ACP agent identifier resolved by acpx (e.g. "claude", "codex", "gemini", "antigravity", "pi", "cursor", "copilot"). */
  agent: string;
  /** Optional custom command override registered in acpx's agent registry for this agent. */
  command?: string;
  /** Optional custom arguments passed alongside the command override. */
  args?: string[];
  /** Optional session name namespace segment for acpx shared sessions. */
  sessionName?: string;
  /** Default working directory when no isolated worktree or localRepoPath is active. */
  cwd?: string;
  model?: string;
  modeId?: string;
  permissionMode?: "approve-all" | "approve-reads" | "deny-all";
  nonInteractivePermissions?: "deny" | "fail";
  /** Optional explicit module path to acpx's runtime entrypoint (overrides dynamic import of "acpx/runtime"). */
  acpxRuntimePath?: string;
  rpcTimeoutMs?: number;
  ttlMs?: number;
}

export type ClaudeCliPermissionMode = "bypassPermissions" | "acceptEdits";

export interface ClaudeCliObservedResult {
  cliSessionId: string;
  permissionMode: ClaudeCliPermissionMode;
  verifiedInit: boolean;
  desktopResumeCommand: string;
  permissionDenials?: string[];
  /** Artifact modes only: the exact tool set that `system/init` reported. */
  tools?: string[];
  toolsAttested?: boolean;
}

export interface ClaudeCliTargetConfig {
  transport: "claude-cli";
  targetId: string;
  /** Absolute path to the local native Claude Code CLI executable (`claude.exe` / `claude`). */
  executable: string;
  /** Optional prefix arguments (for running a fake CLI harness in tests). */
  executableArgs?: string[];
  /** Default absolute project working directory when no isolated worktree or localRepoPath is active. */
  cwd?: string;
  /** Native Claude CLI permission mode (defaults to "bypassPermissions"). Pinned per handoff session. */
  permissionMode?: ClaudeCliPermissionMode;
  /** Strict tool allowlist passed via `--tools` (defaults to ["Read", "Glob", "Grep", "Edit", "Write"]). */
  tools?: string[];
  model?: string;
  effort?: "low" | "medium" | "high" | "max";
  /** Pass `--safe-mode` (default true). */
  safeMode?: boolean;
  /** Pass `--strict-mcp-config` (default true). */
  strictMcpConfig?: boolean;
  /** Pass `--disable-slash-commands` (default true). */
  disableSlashCommands?: boolean;
  /** Milliseconds without a worker heartbeat before an active turn becomes uncertain (default 60_000). */
  staleHeartbeatMs?: number;
  rpcTimeoutMs?: number;
}

export interface AntigravityDesktopTargetConfig {
  transport: "antigravity-desktop";
  /** Require a passive Windows foreground observer before dispatch. */
  observeForeground?: boolean;
  targetId: string;
  /** Explicit allowlist of Antigravity Desktop conversation UUIDs. */
  allowedConversationIds: string[];
  /** Optional Antigravity app data root (defaults to ~/.gemini/antigravity; supports WSL /mnt/c/... and test fixtures). */
  antigravityDir?: string;
  /** Optional companion plugin sidecar ID (defaults to "clawhandoff-antigravity/bridge"). */
  sidecarId?: string;
  /** Optional explicit sidecar data directory override (defaults to <antigravityDir>/sidecar_data/<sidecarId>/data). */
  sidecarDataDir?: string;
  /** Optional allowlist of canonical workspace roots for target conversations. */
  allowedWorkspaces?: string[];
  /** Maximum sidecar heartbeat age in ms before marking sidecar unhealthy (default 20_000). */
  staleHeartbeatMs?: number;
  /** Milliseconds a dispatched message may stay undelivered on an idle chat before reporting a wake stall (default 8_000). */
  wakeGraceMs?: number;
  /** Sidecar dispatch confirmation deadline in ms (default 20_000, max 120_000). */
  senderTimeoutMs?: number;
  rpcTimeoutMs?: number;
}

export interface AntigravitySessionSummary {
  provider: "antigravity";
  sessionId: string;
  conversationId: string;
  projectId: string;
  title: string;
  cwd: string;
  workspacePaths: string[];
  workspaceUris: string[];
  live: boolean;
  liveStatus: "idle" | "busy" | "offline";
  rawStatus: string;
  stepCount: number;
  pendingUndeliveredCount: number;
  lastModifiedTime: string;
  titleUnique: boolean;
  titleCollisionCount: number;
  revision: string;
  sidecarHealthy: boolean;
  canSend: boolean;
  sendBlockedReason?: string;
}

export interface AntigravityDesktopObservedResult {
  conversationId: string;
  projectId: string;
  title: string;
  sidecarId: string;
  dispatchId: string;
  mailboxState: "not_observed" | "pending_undelivered" | "read";
  messageId?: string;
  messageTimestamp?: string;
  nativeTurnRange?: {
    startStepIndex: number;
    endStepIndex: number;
  };
  toolsUsedCount?: number;
  model?: string;
  executorError?: {
    stepIndex: number;
    modelKey?: string;
    summary: string;
  };
}

export type BridgeTargetConfig =
  | GatewayTargetConfig
  | BrowserTargetConfig
  | A2ATargetConfig
  | CodexTargetConfig
  | AcpTargetConfig
  | AcpxTargetConfig
  | ClaudeDesktopTargetConfig
  | ClaudeCliTargetConfig
  | AntigravityDesktopTargetConfig;

export interface BridgeConfig {
  /** Resolved by the config loader when loaded from a JSON file. */
  configFilePath?: string;
  dataDir: string;
  targets: Record<string, BridgeTargetConfig>;
  ghCliPath?: string;
  git?: { commandTimeoutMs?: number; fetchTimeoutMs?: number };
  defaultPublisherOwner?: PublisherOwner;
  defaultWaitBudgetMs?: number;
  /** @deprecated Accepted for compatibility; handoffs have no turn limit. */
  defaultMaxAutonomousTurns?: number | null;
  /** Directories, by root ID, where approved artifacts may be created. Needed only for file delivery. */
  deliveryRoots?: Record<string, string>;
}

export type ArtifactDeliveryContract =
  | { kind: "file"; rootId: string; path: string; requireReview: boolean }
  | { kind: "sealed_only"; purpose: string; requireReview: boolean };

export interface ArtifactReviewTarget {
  handoffId: string;
  turnId: string;
  /** 64 lowercase hexadecimal characters. */
  artifactSha256: string;
}

export interface HandoffEnvelopeV2 {
  schemaVersion: "0.2";
  requestId: string;
  workspaceId: string;
  title: string;
  outcome: string;
  mode: HandoffMode;
  publisherOwner: PublisherOwner;
  gitContext: {
    repoId: string;
    localRepoPath?: string;
    remoteUrlOrPath?: string;
    pinnedBaseCommitSha: string;
    pinnedSourceCommitSha?: string;
    sourceRemoteRef?: string;
    expectedTreeSha?: string;
    lockedPaths?: string[];
    /** Update this open pull request, currently at expectedHeadSha, to a head with expectedTreeSha. */
    updatePullRequest?: { url: string; expectedHeadSha: string };
  };
  requestedCapabilities: {
    allowCodeEdit: boolean;
    receiverWriteRoots?: string[];
    allowBranchPush: boolean;
    allowManagedPublishStage: boolean;
  };
  advisoryInstructions: Array<{
    instruction: string;
    reason: string;
  }>;
  priorEvidence: Array<{
    claim: string;
    sourceRef: string;
  }>;
  nonBindingHints?: string[];
  acceptanceCriteria: string[];
  claudeDesign?: ClaudeDesignContract;
  /** Required for produce_artifact, forbidden otherwise. */
  delivery?: ArtifactDeliveryContract;
  /** Required for review_artifact, forbidden otherwise. */
  reviewOf?: ArtifactReviewTarget;
}

export interface ReportedCheck {
  command: string;
  exitCode?: number;
  environment?: string;
}

export type ReportedDisposition =
  | "completed"
  | "needs_evidence"
  | "blocked"
  | "ready_for_publish_gate";

export interface ReportedResult {
  disposition: ReportedDisposition;
  candidateCommitSha?: string;
  candidateRef?: string;
  prUrl?: string;
  summaryDelta: string;
  blockers: string[];
  claimedChecks: ReportedCheck[];
  /** review_artifact only. Defects are listed in blockers. */
  verdict?: "PASS" | "REVISE";
}

export type ArtifactDeliveryResult =
  | {
      kind: "file";
      state: "committed" | "not_committed";
      rootId: string;
      path: string;
      resolvedPath?: string;
      sha256: string;
      bytes: number;
      replayed?: boolean;
    }
  | {
      kind: "sealed_only";
      state: "approved";
      purpose: string;
      sha256: string;
      bytes: number;
      replayed?: boolean;
    };

export interface ObservedResult {
  /** Observation could not be performed; the attempt is not evidence about the candidate. */
  verificationError?: string;
  reachableRefVerified: boolean;
  /** The candidate is bound to the reported SHA in this handoff's working tree. */
  candidateSource?: "local_worktree";
  observedHeadSha?: string;
  observedTreeSha?: string;
  baseIsAncestor?: boolean;
  treeMatchesExpected?: boolean;
  lockedPathsClean?: boolean;
  violatedPaths?: string[];
  inspectedCommitCount?: number;
  /** A pending observation can have no prior verified PR evidence. */
  reconciledPrState: ReconciledPrState | "unknown";
  reconciledPrUrl?: string;
  verificationNotes?: string[];
  claudeDesign?: ClaudeDesignObservedResult;
  claudeCli?: ClaudeCliObservedResult;
  antigravityDesktop?: AntigravityDesktopObservedResult;
  a2a?: A2AObservedExtensionResult;
  deliveryDiagnosis?: DeliveryDiagnosis;
  /** The exact bytes the bridge extracted from a produce_artifact reply. */
  artifact?: { sha256: string; bytes: number };
  delivery?: ArtifactDeliveryResult;
}

export type OrchestratorAction =
  | "COMPLETE"
  | "POLL_ATTACH"
  | "CONTINUE_AUTONOMOUSLY"
  | "AUTHORIZE_REMOTE_PUBLISH"
  | "PUBLISH_LOCALLY"
  | "AUTHORIZE_ARTIFACT_COMMIT"
  | "ESCALATE_TO_HUMAN"
  /** The browser cannot reach the chat. A person restores it, then attaches again. Nothing is resent. */
  | "RESTORE_BROWSER";

export interface OrchestratorDirective {
  action: OrchestratorAction;
  reason: string;
  /** Always null: the bridge has no turn limit. */
  remainingTurnBudget: null;
  /** Browser handoffs only: why the turn is waiting, when the bridge knows. */
  condition?: BrowserCondition;
}

export interface HandoffResultEnvelopeV2 {
  foregroundEvidence?: import("./turn-foreground.js").ForegroundEvidence;
  schemaVersion: "0.2";
  handoffId: string;
  targetId: string;
  remoteSessionKey?: string;
  remoteSessionUrl?: string;
  turnNumber: number;
  turnId: string;
  dispatchState: DispatchState;
  rawReplyText?: string;
  /** Exact artifact body, on inspect and on sealed_only commit receipts. */
  artifactText?: string;
  verificationPending: boolean;
  verificationError?: string;
  runId: string;
  lifecycleStatus: LifecycleStatus;
  reported?: ReportedResult;
  observed: ObservedResult;
  orchestratorDirective: OrchestratorDirective;
}

export interface SessionRecord {
  handoffId: string;
  requestId: string;
  workspaceId: string;
  targetId: string;
  title: string;
  mode: HandoffMode;
  publisherOwner: PublisherOwner;
  repoId: string;
  localRepoPath?: string;
  remoteUrlOrPath?: string;
  pinnedBaseCommitSha: string;
  pinnedSourceCommitSha?: string;
  sourceRemoteRef?: string;
  expectedTreeSha?: string;
  lockedPaths: string[];
  envelope: HandoffEnvelopeV2;
  remoteSessionKey?: string;
  remoteSessionId?: string;
  remoteSessionUrl?: string;
  targetFingerprint?: string;
  requestFingerprint?: string;
  existingSession?: ExistingSessionBinding;
  worktreeName?: string;
  lifecycleStatus: LifecycleStatus;
  /** Legacy input field. Stored sessions always return null. */
  maxAutonomousTurns: number | null;
  sameBlockerStreak: number;
  lastBlockerFingerprint?: string;
  verifiedPublishHeadSha?: string;
  createdAt: string;
  updatedAt: string;
}

export interface TurnRecord {
  turnId: string;
  handoffId: string;
  turnNumber: number;
  kind: TurnKind;
  idempotencyKey: string;
  dispatchState: DispatchState;
  runId?: string;
  promptText: string;
  createParamsJson?: string;
  rawReplyText?: string;
  reported?: ReportedResult;
  observed?: ObservedResult;
  directive?: OrchestratorDirective;
  errorText?: string;
  createdAt: string;
  updatedAt: string;
}

export interface HandoffSummary {
  handoffId: string;
  requestId: string;
  workspaceId: string;
  targetId: string;
  transport: TargetTransport;
  title: string;
  mode: HandoffMode;
  publisherOwner: PublisherOwner;
  repoId: string;
  remoteSessionKey?: string;
  remoteSessionUrl?: string;
  lifecycleStatus: LifecycleStatus;
  turnNumber: number;
  turnId?: string;
  dispatchState?: DispatchState;
  verificationPending: boolean;
  directiveAction?: OrchestratorAction;
  reconciledPrState: ReconciledPrState;
  reconciledPrUrl?: string;
  createdAt: string;
  updatedAt: string;
}

export interface RivalPrWarning {
  number: number;
  url: string;
  state: string;
  title: string;
  headRefName?: string;
}

export interface DesktopSessionReadiness {
  sessionId: string;
  title: string;
  live: boolean;
  liveStatus: "idle" | "busy" | "waiting" | "offline";
  permissionMode: string;
  inboundPolicy: "accept" | "hold" | "refuse" | "unset";
  canSend: boolean;
  zeroTouchDesignCanvasReady: boolean;
  sendBlockedReason?: string;
}

export interface DesktopPreflightSummary {
  allowlistedCount: number;
  liveIdleCount: number;
  sendReadyCount: number;
  zeroTouchDesignCanvasReadyCount: number;
  sessions: DesktopSessionReadiness[];
}

export interface AntigravityPreflightSummary {
  sidecarHealthy: boolean;
  sidecarId: string;
  sidecarDataDir: string;
  sidecarPid?: number;
  heartbeatAgeMs?: number;
  sidecarIssue?: string;
  allowlistedCount: number;
  liveIdleCount: number;
  sendReadyCount: number;
  sessions: AntigravitySessionSummary[];
}

export interface PreflightResult {
  targetId: string;
  transport?: TargetTransport;
  gatewayHealthy: boolean;
  browserReady?: boolean;
  targetHealthy?: boolean;
  authReady: boolean;
  agentFound: boolean;
  defaultAgentId?: string;
  availableAgentIds: string[];
  agentCard?: {
    name: string;
    version?: string;
    protocolVersion: "1.0" | "0.3";
    rpcUrl: string;
    streaming?: boolean;
    extensions?: A2AExtensionDeclaration[];
    negotiatedExtensions?: string[];
  };
  desktopReadiness?: DesktopPreflightSummary;
  antigravityReadiness?: AntigravityPreflightSummary;
  rivalPullRequests: RivalPrWarning[];
  remediation?: string;
}
