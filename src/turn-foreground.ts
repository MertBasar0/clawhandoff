import { backgroundObservation, isObservationActive, observerRequestId,
  type BackgroundObservation, type BackgroundRecord } from "./background-observation.js";
import { preservesFocus, summarizeTurnStages } from "./foreground-stages.js";
import type { BridgeStore } from "./store.js";
import { contractFingerprint } from "./target-identity.js";
import { BridgeError, type HandoffResultEnvelopeV2, type SessionRecord, type TurnRecord } from "./types.js";

export type ForegroundObserver = Pick<BackgroundObservation, "begin" | "finish">;
export interface ForegroundEvidence {
  state: "pending" | "verified" | "unverified";
  observation: BackgroundRecord;
  phaseSummary: ReturnType<typeof summarizeTurnStages>;
}

function identity(session: SessionRecord, turn: TurnRecord) {
  const binding = contractFingerprint({
    purpose: "desktop-foreground-v1",
    handoff: session.handoffId, request: session.requestId,
    turn: turn.turnId, target: session.targetFingerprint, key: session.remoteSessionKey,
    prompt: turn.promptText,
  });
  return { binding, id: observerRequestId(turn.turnId) };
}

function refused(reason: string): ForegroundEvidence {
  return { state: "unverified", observation: { state: "unknown", reason }, phaseSummary: { state: "unavailable" } };
}

function terminal(turn: TurnRecord) {
  return ["aborted", "failed", "settled"].includes(turn.dispatchState);
}

/** Passive evidence is independent of remote delivery, verification, and publication authority. */
export class TurnForeground {
  constructor(private readonly store: BridgeStore, private readonly root: string,
    private readonly observer: ForegroundObserver = backgroundObservation) {}

  async prepare(session: SessionRecord, turn: TurnRecord) {
    const { id, binding } = identity(session, turn);
    const ready = await this.observer.begin(this.root, id, binding, false);
    if (!isObservationActive(ready)) {
      throw new BridgeError("INVALID_CONTRACT_CONFLICT", "No active foreground observer. No dispatch was authorized.");
    }
    return () => this.store.claimDispatch(session.handoffId, turn.turnId, {binding, ready});
  }

  /** This projection is safe to use from synchronous inspect. Never opens a provider or an observer. */
  read(session: SessionRecord, turn: TurnRecord): ForegroundEvidence | undefined {
    const row = this.store.readForeground(turn.turnId);
    if (!row) return undefined;
    if (row.binding !== identity(session,turn).binding) return refused("foreground_binding_mismatch");
    const {ready, dispatchAt, result} = row;
    if (!result) {
      if (!isObservationActive(ready)) return refused("foreground_window_expired");
      return { state: "pending", observation: ready, phaseSummary: { state: "unavailable" } };
    }
    if (!terminal(turn)) return refused("foreground_terminal_mismatch");
    const phaseSummary = summarizeTurnStages(result, {dispatchAt, settledAt: Date.parse(turn.updatedAt)});
    const verified = turn.dispatchState === "settled" && isObservationActive(ready, dispatchAt)
      && result.state === "completed" && result.startedAt === ready.startedAt && result.endedAt < ready.deadlineAt
      && preservesFocus(result, ready.runId) && (phaseSummary.state === "recorded" || phaseSummary.state === "truncated");
    return {state: verified ? "verified" : "unverified", observation: result, phaseSummary};
  }

  async report(session: SessionRecord, turn: TurnRecord, envelope: HandoffResultEnvelopeV2, started = false) {
    const row = this.store.readForeground(turn.turnId);
    if (!row && !started) return envelope;
    const {id, binding} = identity(session, turn);
    // An attach can race a claim by another process. Only the exact durable
    // terminal turn may stop its observer. Never infer closure from a reply.
    if (envelope.turnId !== turn.turnId || (row && row.binding !== binding)) {
      return {...envelope, foregroundEvidence:refused("foreground_binding_mismatch")};
    }
    if (terminal(turn) && !row?.result) {
      let result: BackgroundRecord;
      try { result = await this.observer.finish(this.root, id, binding); }
      catch { result = {state:"unknown",reason:"observer_finish_unverified"}; }
      if (row) this.store.finishForeground(turn.turnId, binding, result);
    }
    return {...envelope, foregroundEvidence: this.read(session,turn) ?? refused("no_foreground_claim")};
  }
}
