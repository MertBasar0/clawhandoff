import { createHash } from "node:crypto";
import { isArtifactMode, isAttestedReviewPass } from "./artifact.js";
import type {
  HandoffMode,
  LifecycleStatus,
  ObservedResult,
  OrchestratorDirective,
  PublisherOwner,
  ReportedResult,
} from "./types.js";

export interface DirectiveEvaluation {
  directive: OrchestratorDirective;
  sameBlockerStreak: number;
  blockerFingerprint?: string;
}

export function evaluateOrchestratorDirective(params: {
  lifecycleStatus: LifecycleStatus;
  mode?: HandoffMode;
  publicationAttempted?: boolean;
  publisherOwner: PublisherOwner;
  /** @deprecated Accepted for compatibility; the turn count does not affect a directive. */
  turnNumber?: number;
  /** @deprecated Accepted for compatibility; handoffs have no turn limit. */
  maxAutonomousTurns?: number | null;
  priorSameBlockerStreak: number;
  priorBlockerFingerprint?: string;
  reported?: ReportedResult;
  evidenceSourceRefs?: readonly string[];
  observed: ObservedResult;
  /** produce_artifact: the delivery contract requires an independent PASS. */
  artifactReviewRequired?: boolean;
}): DirectiveEvaluation {
  if (params.lifecycleStatus === "uncertain") {
    return {
      directive: {
        action: "ESCALATE_TO_HUMAN",
        reason: "The submission or its result could not be confirmed. Attach checks the recorded session without resending. Reconcile it before starting new work.",
        remainingTurnBudget: null,
      },
      sameBlockerStreak: params.priorSameBlockerStreak,
      blockerFingerprint: params.priorBlockerFingerprint,
    };
  }
  if (params.lifecycleStatus === "running") {
    return {
      directive: {
        action: "POLL_ATTACH",
        reason:
          "Target turn is still in progress or awaiting reconciliation. Call bridge_handoff_attach with this handoffId without starting a new run.",
        remainingTurnBudget: null,
      },
      sameBlockerStreak: params.priorSameBlockerStreak,
      blockerFingerprint: params.priorBlockerFingerprint,
    };
  }

  if (params.lifecycleStatus === "aborted" || params.lifecycleStatus === "failed") {
    return {
      directive: {
        action: "ESCALATE_TO_HUMAN",
        reason: `Target run ended in "${params.lifecycleStatus}" state. Inspect observed diagnostics before deciding whether to continue or restart.`,
        remainingTurnBudget: null,
      },
      sameBlockerStreak: params.priorSameBlockerStreak,
      blockerFingerprint: params.priorBlockerFingerprint,
    };
  }

  if (isArtifactMode(params.mode)) return evaluateArtifactDirective(params);

  if (params.observed.reconciledPrState === "uncertain_in_flight" &&
      (params.reported?.prUrl || params.publicationAttempted)) {
    return {
      directive: {
        action: "ESCALATE_TO_HUMAN",
        reason: "Publication may already be in flight. Reconcile the recorded PR before taking another action.",
        remainingTurnBudget: null,
      },
      sameBlockerStreak: params.priorSameBlockerStreak,
      blockerFingerprint: params.priorBlockerFingerprint,
    };
  }

  // Contract violation check: observed facts always outrank reported claims.
  if (params.observed.lockedPathsClean === false) {
    const violated = (params.observed.violatedPaths ?? []).join(", ") || "unknown";
    const fingerprint = `violation:locked:${violated}`;
    const streak = fingerprint === params.priorBlockerFingerprint ? params.priorSameBlockerStreak + 1 : 1;
    if (streak < 2 && params.publisherOwner === "remote_gated") {
      return {
        directive: {
          action: "CONTINUE_AUTONOMOUSLY",
          reason: `CONTRACT_VIOLATION: Target modified locked path(s) [${violated}] or diverged from pinned base. Do NOT authorize publish. Instruct target via bridge_handoff_continue to reset strictly to the pinned commit/tree, or escalate if intentional.`,
          remainingTurnBudget: null,
        },
        sameBlockerStreak: streak,
        blockerFingerprint: fingerprint,
      };
    }
    return {
      directive: {
        action: "ESCALATE_TO_HUMAN",
        reason: `CONTRACT_VIOLATION: Target modified locked path(s) [${violated}]. Publication is blocked.`,
        remainingTurnBudget: null,
      },
      sameBlockerStreak: streak,
      blockerFingerprint: fingerprint,
    };
  }

  if (params.observed.treeMatchesExpected === false) {
    return {
      directive: {
        action: "ESCALATE_TO_HUMAN",
        reason: `CONTRACT_VIOLATION: Observed Git Tree-SHA (${params.observed.observedTreeSha ?? "unknown"}) does not match expected immutable Tree-SHA. Publication is blocked.`,
        remainingTurnBudget: null,
      },
      sameBlockerStreak: params.priorSameBlockerStreak + 1,
      blockerFingerprint: `violation:tree:${params.observed.observedTreeSha ?? "none"}`,
    };
  }

  const reported = params.reported;
  const blockerFingerprint = computeBlockerFingerprint(reported, params.observed, params.evidenceSourceRefs);
  const sameBlockerStreak =
    blockerFingerprint && blockerFingerprint === params.priorBlockerFingerprint
      ? params.priorSameBlockerStreak + 1
      : blockerFingerprint
        ? 1
        : 0;

  if (sameBlockerStreak >= 2) {
    return {
      directive: {
        action: "ESCALATE_TO_HUMAN",
        reason:
          "Stagnation detected: identical blocker repeated across 2 consecutive turns with no new observed commit or submitted evidence reference. Surface exact evidence and blocker to the user.",
        remainingTurnBudget: null,
      },
      sameBlockerStreak,
      blockerFingerprint,
    };
  }

  if (
    reported?.disposition === "ready_for_publish_gate" ||
    reported?.disposition === "completed"
  ) {
    if (params.publisherOwner !== "none" && params.observed.reachableRefVerified &&
        params.observed.reconciledPrState === "uncertain_in_flight") {
      return {
        directive: {
          action: "ESCALATE_TO_HUMAN",
          reason: "Publication is uncertain. Reconcile the existing PR before issuing publication instructions.",
          remainingTurnBudget: null,
        },
        sameBlockerStreak,
        blockerFingerprint,
      };
    }
    if (params.publisherOwner !== "none" && params.observed.reachableRefVerified &&
        (reported.candidateCommitSha || params.publisherOwner === "remote_gated") &&
        reported.candidateCommitSha?.toLowerCase() !== params.observed.observedHeadSha) {
      return {
        directive: {
          action: "CONTINUE_AUTONOMOUSLY",
          reason: "The target must confirm the full commit it checked matches the reachable candidate head before publication.",
          remainingTurnBudget: null,
        },
        sameBlockerStreak,
        blockerFingerprint,
      };
    }
    // Already published and verified open.
    if (params.observed.reconciledPrState === "open_verified") {
      return {
        directive: {
          action: "COMPLETE",
          reason: `Task settled and pull request is verified open (${params.observed.reconciledPrUrl ?? "URL recorded"}). Present final verified outcome to the user.`,
          remainingTurnBudget: null,
        },
        sameBlockerStreak: 0,
        blockerFingerprint: undefined,
      };
    }

    if (params.publisherOwner === "remote_gated") {
      if (
        params.observed.reachableRefVerified &&
        params.observed.baseIsAncestor === true &&
        params.observed.lockedPathsClean === true
      ) {
        return {
          directive: {
            action: "AUTHORIZE_REMOTE_PUBLISH",
            reason: `Stage-1 candidate commit ${params.observed.observedHeadSha} passed checkout-free Git object verification. Call bridge_handoff_continue(intent="authorize_publish") to unlock Stage-2 managed PR creation for this exact commit.`,
            remainingTurnBudget: null,
          },
          sameBlockerStreak: 0,
          blockerFingerprint: undefined,
        };
      }
      return {
        directive: {
          action: "CONTINUE_AUTONOMOUSLY",
          reason:
            "Target reported completion/ready_for_publish_gate, but no reachable candidate Git ref has been verified yet. Ask target to push its candidate branch ref or call bridge_verify_git with the reachable ref.",
          remainingTurnBudget: null,
        },
        sameBlockerStreak,
        blockerFingerprint,
      };
    }

    if (params.publisherOwner === "local") {
      if (
        params.observed.reachableRefVerified &&
        params.observed.lockedPathsClean === true
      ) {
        return {
          directive: {
            action: "PUBLISH_LOCALLY",
            reason: `Candidate commit ${params.observed.observedHeadSha} passed checkout-free Git verification. Local publisher owner may now publish or present the verified branch to the user.`,
            remainingTurnBudget: null,
          },
          sameBlockerStreak: 0,
          blockerFingerprint: undefined,
        };
      }
    }

    if (params.publisherOwner === "none" && (params.mode !== "verify_only" ||
        (params.observed.reachableRefVerified && params.observed.treeMatchesExpected === true &&
          params.observed.lockedPathsClean === true))) {
      return {
        directive: {
          action: "COMPLETE",
          reason: "Target reports completion. Check the evidence against the acceptance criteria and present the result; no publication was requested.",
          remainingTurnBudget: null,
        },
        sameBlockerStreak: 0,
        blockerFingerprint: undefined,
      };
    }
  }

  // Resolvable objection / missing proof / blocker loop (RFC v0.2 Section 4 autonomous resolution contract).
  return {
    directive: {
      action: "CONTINUE_AUTONOMOUSLY",
      reason: params.mode === "verify_only" && reported?.disposition === "completed" && !params.observed.reachableRefVerified
        ? "No reachable Git candidate was verified. Supply the pinned source or a reachable ref before claiming verification is complete."
        : "Target raised an objection, evidence request, or actionable blocker. Do NOT relay raw pushback to the user: verify against pinned local commits/tests, gather proof or apply bounded in-scope fix, and call bridge_handoff_continue on this same handoffId.",
      remainingTurnBudget: null,
    },
    sameBlockerStreak,
    blockerFingerprint,
  };
}

/** Settled turns of the opt-in artifact modes. They never involve Git or a pull request. */
function evaluateArtifactDirective(
  params: Parameters<typeof evaluateOrchestratorDirective>[0],
): DirectiveEvaluation {
  const { reported, observed } = params;
  const decide = (action: OrchestratorDirective["action"], reason: string): DirectiveEvaluation => ({
    directive: { action, reason, remainingTurnBudget: null },
    sameBlockerStreak: 0,
    blockerFingerprint: undefined,
  });

  if (params.mode === "review_artifact") {
    if (reported?.verdict === "REVISE") {
      return decide("COMPLETE", "Independent review verdict: REVISE. This digest can no longer be committed. Send the defects in reported.blockers to the producer with bridge_handoff_continue, then review its new artifact in a new review_artifact handoff.");
    }
    if (isAttestedReviewPass(reported, observed)) {
      return decide("COMPLETE", "Independent review verdict: PASS, from a session attested to have no tools. Pass this handoffId as reviewHandoffId to bridge_artifact_commit on the producer handoff.");
    }
    return decide("ESCALATE_TO_HUMAN", "The review returned no valid verdict. A PASS must be completed, without blockers and from an attested toolless session. Start a new review_artifact handoff or inspect the reply.");
  }

  if (observed.delivery?.kind === "sealed_only") {
    return decide("COMPLETE", `The exact bytes with SHA-256 ${observed.delivery.sha256} are approved for: ${observed.delivery.purpose}. The bridge approved this use; it did not perform or observe any external side effect.`);
  }
  if (observed.delivery) {
    return decide("COMPLETE", `The artifact with SHA-256 ${observed.delivery.sha256} was created at ${observed.delivery.resolvedPath ?? observed.delivery.path} and read back.`);
  }
  if (observed.artifact) {
    const caveat = reported?.disposition === "completed"
      ? ""
      : ` The producer reported "${reported?.disposition ?? "nothing"}", so check reported.blockers first.`;
    const gate = params.artifactReviewRequired
      ? "Its contract requires an independent review: start a review_artifact handoff for this turn and digest, and call bridge_artifact_commit with its reviewHandoffId only after it returns PASS."
      : "Its contract does not require a review. Check the artifact with bridge_handoff_inspect, then call bridge_artifact_commit with this turn and digest.";
    return decide("AUTHORIZE_ARTIFACT_COMMIT", `Extracted an artifact of ${observed.artifact.bytes} bytes with SHA-256 ${observed.artifact.sha256}. ${gate}${caveat}`);
  }

  const blockerFingerprint = computeBlockerFingerprint(reported, observed, params.evidenceSourceRefs);
  const sameBlockerStreak = !blockerFingerprint ? 0
    : blockerFingerprint === params.priorBlockerFingerprint ? params.priorSameBlockerStreak + 1 : 1;
  const stalled = sameBlockerStreak >= 2;
  return {
    directive: {
      action: stalled ? "ESCALATE_TO_HUMAN" : "CONTINUE_AUTONOMOUSLY",
      reason: stalled
        ? "The producer failed to return a valid artifact for the same reason twice in a row. Inspect its replies before continuing."
        : "The producer returned no valid artifact, so nothing can be committed. Address reported.blockers with bridge_handoff_continue on this handoffId.",
      remainingTurnBudget: null,
    },
    sameBlockerStreak,
    blockerFingerprint,
  };
}

function computeBlockerFingerprint(
  reported: ReportedResult | undefined,
  observed: ObservedResult,
  evidenceSourceRefs: readonly string[] = [],
): string | undefined {
  if (!reported) {
    return undefined;
  }
  if (reported.disposition !== "needs_evidence" && reported.disposition !== "blocked") {
    return undefined;
  }
  const normalizedBlockers = reported.blockers
    .map((b) => b.trim().toLowerCase().replace(/\s+/g, " "))
    .filter((b) => b.length > 0)
    .sort();
  const payload = JSON.stringify({
    disposition: reported.disposition,
    blockers:
      normalizedBlockers.length > 0
        ? normalizedBlockers
        : [reported.summaryDelta.trim().toLowerCase().slice(0, 200)],
    head: observed.observedHeadSha ?? "none",
    evidence: [...new Set(evidenceSourceRefs)].sort(),
  });
  return createHash("sha256").update(payload).digest("hex").slice(0, 24);
}
