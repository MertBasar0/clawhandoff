import type { BackgroundRecord, ForegroundOwner } from "./background-observation.js";

// These are local workflow intervals. Neither a transition's source nor the
// exact duration of a remote model invocation can be deduced from them.
export interface CoordinationClock {
  producerStart: number;
  producerEnd: number;
  planReserved: number;
  reviewStart: number;
  reviewEnd: number;
}

export interface TurnClock {
  dispatchAt: number;
  settledAt: number;
}

const uncertaintyMs = 32;

export function preservesFocus(proof: BackgroundRecord, expectedRun: string | undefined): boolean {
  return proof.state === "completed" && proof.runId === expectedRun && proof.samples >= 2 &&
    proof.providerTransitions === 0 && proof.diagnosticTransitions === 0 && proof.ambiguousTransitions === 0 &&
    (proof.otherTransitions === 0 ? proof.classification === "unchanged" : proof.classification === "other");
}

function summarize<const Stage extends string>(proof: BackgroundRecord, edges: number[], stages: Stage[]) {
  if (proof.state !== "completed" || !proof.transitionTiming) return { state: "unavailable" as const };
  const { startedAt, terminalAt, transitionTiming } = proof;
  const all = [startedAt, ...edges, terminalAt, proof.endedAt];
  if (!all.every((n, i) => Number.isSafeInteger(n) && n >= 0 && (!i || all[i - 1]! <= n))) {
    return { state: "inconsistent" as const };
  }
  const counts: Partial<Record<Stage | "boundary", Partial<Record<ForegroundOwner, number>>>> = {};
  const offsetsMs = edges.map(n => n - startedAt);
  for (const { offsetMs, owner } of transitionTiming.entries) {
    // A native stopwatch offset and the UTC span can differ by up to 32 ms.
    // Keep ties and near-edge observations separate from participant stages.
    const stage = offsetsMs.some(ms => Math.abs(ms - offsetMs) <= uncertaintyMs)
      ? "boundary" : stages[offsetsMs.filter(ms => ms < offsetMs).length]!;
    const bucket = counts[stage] ?? {};
    bucket[owner] = (bucket[owner] ?? 0) + 1;
    counts[stage] = bucket;
  }
  return {
    state: transitionTiming.omitted ? "truncated" as const : "recorded" as const,
    uncertaintyMs, offsetsMs, counts, omitted: transitionTiming.omitted,
  };
}

export function summarizeTurnStages(proof: BackgroundRecord, clock: TurnClock) {
  return summarize(proof, [clock.dispatchAt, clock.settledAt], ["startup", "dispatchThroughSettlement", "closing"]);
}

export function summarizeStages(proof: BackgroundRecord, clock: CoordinationClock) {
  return summarize(proof,
    [clock.producerStart, clock.producerEnd, clock.planReserved, clock.reviewStart, clock.reviewEnd],
    ["startup", "producer", "handoff", "planThroughReviewReservation", "review", "closing"]);
}
