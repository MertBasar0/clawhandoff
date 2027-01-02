import type { BrowserCondition } from "../browser-health.js";
import type { GitHubReconciler } from "../github-reconciler.js";
import type { BridgeStore } from "../store.js";
import type {
  A2AObservedExtensionResult,
  AntigravityDesktopObservedResult,
  BridgeConfig,
  BridgeTargetConfig,
  ClaudeCliObservedResult,
  DeliveryDiagnosis,
  HandoffMode,
  HandoffResultEnvelopeV2,
  ObservedResult,
  OrchestratorAction,
  PreflightResult,
  SessionRecord,
  TargetTransport,
  TurnRecord,
} from "../types.js";

export function buildUncertainObserved(
  ctx: TransportHostContext,
  handoffId: string,
  errorText: string,
  deliveryDiagnosis: DeliveryDiagnosis,
): ObservedResult {
  const pubLedger = ctx.store.getPublicationLedger(handoffId);
  return {
    reachableRefVerified: false,
    reconciledPrState: pubLedger.prState,
    reconciledPrUrl: pubLedger.prUrl,
    verificationNotes: [errorText],
    deliveryDiagnosis,
  };
}

export interface DirectiveOverride {
  action: OrchestratorAction;
  reason: string;
  condition?: BrowserCondition;
  deliveryDiagnosis?: DeliveryDiagnosis;
}

export interface TransportHostContext {
  /** Only available for the exact desktop turn whose observer has armed. */
  claimObservedDispatch?: () => boolean;
  readonly config: BridgeConfig;
  readonly store: BridgeStore;
  readonly githubReconciler: GitHubReconciler;
  resolveExecutionCwd(session: SessionRecord, fallbackCwd?: string): string | undefined;
  requireSession(handoffId: string): SessionRecord;
  requireLatestTurn(handoffId: string, expectedTurnId?: string): TurnRecord;
  inspectHandoff(params: { handoffId: string; expectedTurnId?: string }): HandoffResultEnvelopeV2;
  finalizeSettledTurn(params: {
    session: SessionRecord;
    turn: TurnRecord;
    terminalReplyText?: string;
    runFailedError?: string;
    a2aInputRequired?: boolean;
    a2aObserved?: A2AObservedExtensionResult;
    claudeCliObserved?: ClaudeCliObservedResult;
    antigravityDesktopObserved?: AntigravityDesktopObservedResult;
    deliveryDiagnosis?: DeliveryDiagnosis;
  }): Promise<HandoffResultEnvelopeV2>;
  buildRunningOrUncertainResult(
    session: SessionRecord,
    turn: TurnRecord,
    override?: DirectiveOverride,
  ): HandoffResultEnvelopeV2;
  buildEnvelopeFromRecords(
    session: SessionRecord,
    turn: TurnRecord,
  ): HandoffResultEnvelopeV2;
}

export interface TransportAdapter<TTarget extends BridgeTargetConfig = BridgeTargetConfig> {
  readonly transport: TargetTransport;
  readonly supportsLocalWorktree: boolean;
  /** `mode` lets a transport give the artifact modes their own route profile. */
  buildRemoteSessionKey(target: TTarget, handoffId: string, mode?: HandoffMode): string;
  initialRemoteSessionUrl?(target: TTarget): string | undefined;
  matchesSession(session: SessionRecord, target: TTarget): boolean;
  preflight(
    target: TTarget,
    params: { targetId: string; repoId?: string; issueQuery?: string },
    ctx: TransportHostContext,
  ): Promise<PreflightResult>;
  attachTurn(
    session: SessionRecord,
    turn: TurnRecord,
    target: TTarget,
    waitBudgetMs: number,
    ctx: TransportHostContext,
  ): Promise<HandoffResultEnvelopeV2>;
  abortTurn(
    session: SessionRecord,
    turn: TurnRecord,
    target: TTarget,
    params: { reason?: string },
    ctx: TransportHostContext,
  ): Promise<HandoffResultEnvelopeV2>;
  close(): Promise<void>;
}
