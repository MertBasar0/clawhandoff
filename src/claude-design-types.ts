import type { ClaudeSenderStop } from "./claude-sender-stop.js";

export type DesignFileKind = "brief" | "html" | "image" | "file";
export type ClaudeDesktopSessionProfile = "general" | "design";

/** Official Claude Desktop "Yapılar -> Tasarım" (Artifacts -> Design) template type slug. */
export const CLAUDE_DESIGN_ARTIFACT_TYPE_SLUG = "bcd2878f-a88d-4094-a616-8e39d8a5fd8a";

export type ClaudeDesignCanvasInput =
  | boolean
  | {
      enabled?: boolean;
      title?: string;
      typeSlug?: string;
    };

export interface NormalizedDesignCanvasConfig {
  enabled: true;
  title: string;
  explicitTitle?: string;
  typeSlug: string;
}

export type DesignFileAccessKind =
  | "file_read"
  | "image_read"
  | "html_source_read"
  | "html_rendered_view";

export interface ClaudeDesktopTargetConfig {
  transport: "desktop";
  /** Require a passive Windows foreground observer before dispatch. */
  observeForeground?: boolean;
  provider: "claude";
  targetId: string;
  /** Explicit allowlist of Claude Desktop session IDs (`local_<uuid>`) or CLI UUIDs. */
  allowedSessionIds: string[];
  /** Directory containing Claude Desktop `local_<uuid>.json` metadata files (flat or nested). */
  sessionDirectory: string;
  /** One or more directories containing `<cliSessionId>.jsonl` transcripts (flat or nested). */
  transcriptDirectories: string[];
  /** Native Claude Code executable (`claude.exe` / `claude`), or test runner when `executableArgs` is set. */
  executable: string;
  /** Optional prefix arguments for running a fake provider harness in CPU or clean-install tests. */
  executableArgs?: string[];
  /** Optional SHA-256 digest pin of `executable`. */
  executableSha256?: string;
  /** Isolated directory for sender hooks, claims, grants, and stop diagnostics. */
  controlDirectory?: string;
  /** Optional allowlist of canonical workspace roots for receivers. */
  allowedWorkspaces?: string[];
  /** Sender subprocess deadline in ms (default 60_000, max 120_000). */
  senderTimeoutMs?: number;
  rpcTimeoutMs?: number;
}

export interface ExistingSessionBinding {
  sessionId: string;
  cliSessionId?: string;
  title?: string;
  expectedCwd?: string;
  expectedParentSessionId?: string | null;
  expectedRootSessionId?: string;
  expectedRevision?: string;
}

export interface ExistingSessionSelector {
  sessionId?: string;
  cliSessionId?: string;
  title?: string;
  expectedCwd?: string;
  expectedParentSessionId?: string | null;
  expectedRootSessionId?: string;
  expectedRevision?: string;
}

export interface ClaudeDesignFileSpec {
  path: string;
  kind?: DesignFileKind;
  label?: string;
}

export interface NormalizedDesignFile {
  requestedPath: string;
  canonicalPath: string;
  matchKey: string;
  displayName: string;
  kind: DesignFileKind;
  label?: string;
}

export interface NormalizedDesignOutputTarget {
  requestedPath: string;
  canonicalPath: string;
  matchKey: string;
}

export interface ClaudeDesignContract {
  kind: "claude_design";
  /** Contract schema version for strict idempotency comparison (v2 persists all prompt-shaping fields). */
  contractVersion?: 2;
  /**
   * Session handoff profile:
   * - `"general"`: domain-agnostic existing Claude Desktop Code handoff (settles COMPLETE on verified turn closure + observed file/tool facts without design-intent regex gating).
   * - `"design"`: design-handoff verifier profile requiring concrete design decision, Design Canvas output, or designated design artifact output (`designStarted`). Defaults to `"design"` for legacy persisted contracts.
   */
  profile?: ClaudeDesktopSessionProfile;
  desktopSessionId: string;
  cliSessionId: string;
  chatTitle: string;
  expectedCwd: string;
  parentSessionId: string | null;
  rootSessionId: string;
  taskTitle?: string;
  brief: string;
  workspaceRoot: string;
  files: NormalizedDesignFile[];
  /** Exact acceptance criteria embedded in the compiled task prompt (empty array when none specified). */
  acceptanceCriteria?: string[];
  /** Optional task-associated output files that qualify for `first_output`. */
  outputFiles?: NormalizedDesignOutputTarget[];
  /** Optional dedicated design-output directories whose writes qualify for `first_output`. */
  outputDirectories?: NormalizedDesignOutputTarget[];
  /** Optional "Yapılar -> Tasarım" (`mcp__claude-artifacts__create_from_type`) Design Canvas activation contract. */
  designCanvas?: NormalizedDesignCanvasConfig;
}

export interface ClaudeSessionSummary {
  provider: "claude";
  sessionId: string;
  cliSessionId: string;
  title: string;
  cwd: string;
  parentId: string | null;
  rootId: string;
  archived: boolean;
  permissionMode: string;
  inboundPolicy: "accept" | "hold" | "refuse" | "unset";
  live: boolean;
  liveStatus: "idle" | "busy" | "waiting" | "offline";
  pid?: number;
  startedAt?: number;
  completedTurns: number;
  lastAssistantUuid?: string | null;
  titleUnique: boolean;
  titleCollisionCount: number;
  cwdMatchesLive: boolean;
  revision: string;
  canSend: boolean;
  sendBlockedReason?: string;
}

export interface FileReadFailure {
  toolUseId: string;
  toolName: string;
  callRowUuid: string;
  resultRowUuid?: string;
  reason: string;
}

export interface FileEvidenceEntry {
  path: string;
  requestedPath: string;
  displayName: string;
  kind: DesignFileKind;
  label?: string;
  status: "verified" | "awaiting_evidence" | "failed_read";
  accessKind?: DesignFileAccessKind;
  /** For HTML files: false when only source was read via Read; true only when rendered/viewed. Null for non-HTML. */
  htmlRendered: boolean | null;
  toolName?: string;
  toolUseId?: string;
  sourceReadToolUseId?: string;
  renderedToolUseId?: string;
  callRowUuid?: string;
  resultRowUuid?: string;
  receiverSessionId?: string;
  turnId?: string;
  failedAttempts: FileReadFailure[];
  note: string;
}

export interface UnmatchedFileRead {
  path: string;
  toolName: string;
  toolUseId: string;
  reason: "different_directory_same_basename" | "not_in_task_list" | "failed_read";
}

export interface FileEvidenceSummary {
  verifiedCount: number;
  totalCount: number;
  pendingCount: number;
  ratio: string;
  files: FileEvidenceEntry[];
  unmatchedReads: UnmatchedFileRead[];
}

export interface DesignStartDecision {
  element?: string;
  action: string;
  from?: string;
  to?: string;
  rationale?: string;
}

export interface IgnoredDesignWrite {
  path: string;
  toolName: string;
  toolUseId: string;
  callRowUuid: string;
  resultRowUuid: string;
  reason: "outside_workspace" | "not_task_output" | "failed_write";
}

export interface DesignStartEvidence {
  observed: boolean;
  basis?: "first_output" | "canvas_output" | "structured_design_decision" | "design_decision";
  rowUuid?: string;
  resultRowUuid?: string;
  turnId?: string;
  receiverCliSessionId?: string;
  receiverDesktopSessionId?: string;
  toolName?: string;
  toolUseId?: string;
  outputPath?: string;
  artifactSlug?: string;
  artifactUrl?: string;
  decisions?: DesignStartDecision[];
  excerpt?: string;
  ignoredOutputs?: IgnoredDesignWrite[];
  reason: string;
}

export interface PendingToolApprovalEvidence {
  toolName: string;
  toolUseId: string;
  callRowUuid: string;
}

export interface DesignCanvasEvidence {
  requested: boolean;
  expectedTypeSlug?: string;
  containerCreated: boolean;
  filesPublished: boolean;
  typeSlug?: string;
  artifactSlug?: string;
  artifactUrl?: string;
  title?: string;
  version?: string;
  publishedFilesCount?: number;
  createToolUseId?: string;
  createCallRowUuid?: string;
  createResultRowUuid?: string;
  publishToolUseId?: string;
  publishCallRowUuid?: string;
  publishResultRowUuid?: string;
  pendingApprovalToolName?: string;
  pendingApprovalToolUseId?: string;
}

export interface ClaudeDesignMilestones {
  senderAccepted: {
    observed: boolean;
    providerMessageId?: string;
    senderId?: string;
    toolUseId?: string;
    recoveredFromTranscript?: boolean;
  };
  requestVisibleInReceiver: {
    observed: boolean;
    inputRowUuid?: string;
    receiverCliSessionId?: string;
    receiverDesktopSessionId?: string;
    providerMessageId?: string;
    turnId?: string;
    permissionMode?: string;
  };
  filesOpened: FileEvidenceSummary;
  designStarted: DesignStartEvidence;
  designCanvas?: DesignCanvasEvidence;
  turnClosed: {
    observed: boolean;
    providerTurnId?: string;
    terminalAssistantUuid?: string;
    stopHookRowUuid?: string;
    completedTurnsBefore?: number;
    completedTurnsAfter?: number;
    answer?: string;
  };
}

export type ClaudeDesignStage =
  | "none"
  | "local_refused"
  | "sender_accepted"
  | "request_visible"
  | "files_opened"
  | "design_started"
  | "turn_closed";

export type ClaudeDeliveryDiagnosisCategory =
  | "local_pre_send_refusal"
  | "sender_transport_error"
  | "provider_explicit_rejection"
  | "observed_permission_refuse"
  | "observed_permission_hold"
  | "observed_permission_mismatch"
  | "provider_reported_timeout"
  | "delivery_outcome_unknown"
  | "awaiting_receiver_delivery"
  | "receiver_turn_in_progress"
  | "completed";

export interface SenderTransportStatus {
  status:
    | "ok"
    | "local_refused"
    | "transport_error"
    | "tls_error"
    | "provider_rejected"
    | "sender_timeout"
    | "unknown";
  errorCode?: ClaudeSenderStop["reason"];
  lastStage?: ClaudeSenderStop["lastStage"];
  detail: string;
}

export interface ReceiverDeliveryOutcome {
  status:
    | "confirmed_unsent"
    | "accepted_awaiting_receiver"
    | "visible_in_receiver"
    | "completed"
    | "rejected_by_provider"
    | "provider_reported_timeout"
    | "uncertain";
  detail: string;
}

export interface ClaudeDeliveryDiagnosis {
  category: ClaudeDeliveryDiagnosisCategory;
  summary: string;
  senderTransport: SenderTransportStatus;
  deliveryOutcome: ReceiverDeliveryOutcome;
  targetChat: {
    title: string;
    desktopSessionId: string;
    cliSessionId: string;
    cwd: string;
    permissionMode?: string;
    inboundPolicy?: "accept" | "hold" | "refuse" | "unset";
  };
  senderPermissionMode: "default";
  permissionAssessment: {
    status:
      | "compatible"
      | "explicit_refuse"
      | "explicit_hold"
      | "default_mode_mismatch"
      | "possible_unconfirmed"
      | "unknown";
    detail: string;
  };
  observerWaitExpired: boolean;
  /** Observer timeout never implies the provider dropped the message. */
  providerDroppedAssumed: false;
  providerStop?: ClaudeSenderStop;
  operatorAction?: string;
  reattachCommand: string;
  reattachMcpTool: {
    tool: "bridge_handoff_attach";
    arguments: { handoffId: string };
  };
}

export interface ClaudeDesignObservedResult {
  target: {
    desktopSessionId: string;
    cliSessionId: string;
    title: string;
    cwd: string;
    parentId: string | null;
    rootId: string;
    permissionMode: string;
    inboundPolicy: "accept" | "hold" | "refuse" | "unset";
  };
  requestId: string;
  handoffId: string;
  turnId: string;
  turnNumber: number;
  milestones: ClaudeDesignMilestones;
  lastVerifiedStage: ClaudeDesignStage;
  missingEvidence: string[];
  pendingToolApproval?: PendingToolApprovalEvidence;
  diagnosis: ClaudeDeliveryDiagnosis;
  /** Number of actual sender dispatches recorded for this handoff turn (0 or 1). */
  sendsRecorded: number;
}
