import { z } from "zod";
import { isArtifactMode } from "./artifact.js";
import { DELIVERY_ROOT_ID, validateDeliveryPath } from "./file-delivery.js";
import { BridgeError, type HandoffEnvelopeV2, type PublisherOwner } from "./types.js";

const HEX_SHA_40 = /^[0-9a-fA-F]{40}$/;
const noNullBytes = (value: string) => !value.includes("\0");
const safeText = (min: number, max: number) =>
  z.string().min(min).max(max).refine(noNullBytes, "Text must not contain null bytes (\\u0000).");

export const Sha40Schema = z
  .string()
  .regex(HEX_SHA_40, "Must be a resolved 40-character hexadecimal Git SHA (not a moving branch or tag ref).");

export const Sha256Schema = z
  .string()
  .regex(/^[0-9a-f]{64}$/, "Must be a 64-character lowercase hexadecimal SHA-256 digest.");

const PULL_URL = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*$/;

export const PublisherOwnerSchema = z.enum(["none", "local", "remote_gated"]);
const WaitBudgetMsSchema = z
  .number()
  .int()
  .min(0)
  .max(120_000)
  .describe("Milliseconds to wait for turn completion before returning POLL_ATTACH (0-120000).");

export function normalizeLockedPath(rawPath: string): string {
  const trimmed = rawPath.trim().replace(/\\/g, "/").replace(/^\.\/+/, "");
  if (!trimmed || trimmed.startsWith("/") || trimmed.split("/").includes("..")) {
    throw new BridgeError(
      "INVALID_INPUT",
      `Invalid lockedPath entry "${rawPath}". Locked paths must be clean repository-relative paths without ".." segments.`,
    );
  }
  return trimmed;
}

const ArtifactDeliverySchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("file"),
    rootId: z.string().regex(DELIVERY_ROOT_ID),
    path: safeText(1, 1_024).describe("New file to create, relative to the configured delivery root, with / separators. Its parent directory must exist."),
    requireReview: z.boolean(),
  }).strict(),
  z.object({
    kind: z.literal("sealed_only"),
    purpose: safeText(1, 1_000).describe("What the approved bytes may be used for. The bridge approves the bytes; it does not perform the action."),
    requireReview: z.boolean(),
  }).strict(),
]);

const ArtifactReviewTargetSchema = z.object({
  handoffId: safeText(1, 128),
  turnId: safeText(1, 128),
  artifactSha256: Sha256Schema,
}).strict();

export const HandoffEnvelopeV2Schema = z.object({
  schemaVersion: z.literal("0.2"),
  requestId: safeText(1, 128),
  workspaceId: safeText(1, 200),
  title: safeText(3, 160),
  outcome: safeText(10, 4_000),
  mode: z.enum([
    "investigate",
    "implement",
    "verify_only",
    "publish_unchanged",
    "produce_artifact",
    "review_artifact",
  ]),
  publisherOwner: PublisherOwnerSchema.optional().describe(
    'Defaults to bridge defaultPublisherOwner ("remote_gated" unless configured otherwise). Use "none" when no PR is requested or "local" when local publication is explicitly requested.',
  ),
  gitContext: z.object({
    repoId: safeText(1, 200),
    localRepoPath: safeText(1, 1_024).optional(),
    remoteUrlOrPath: safeText(1, 1_024).optional(),
    pinnedBaseCommitSha: Sha40Schema,
    pinnedSourceCommitSha: Sha40Schema.optional(),
    sourceRemoteRef: safeText(1, 256).optional(),
    expectedTreeSha: Sha40Schema.optional(),
    lockedPaths: z.array(safeText(1, 512)).max(200).optional(),
    updatePullRequest: z.object({
      url: z.string().regex(PULL_URL, "Use the pull request's https://github.com/<owner>/<repo>/pull/<number> URL."),
      expectedHeadSha: Sha40Schema.describe("The pull request head before this handoff publishes. Publication is detected when the head moves to a commit with expectedTreeSha."),
    }).strict().optional().describe("Update this existing pull request instead of opening a new one. Requires expectedTreeSha."),
  }),
  requestedCapabilities: z.object({
    allowCodeEdit: z.boolean(),
    receiverWriteRoots: z
      .array(safeText(1, 4096))
      .min(1)
      .max(16)
      .optional()
      .describe(
        "Persistent writable directories required on the receiver. Must match its operator-configured offline sandbox.",
      ),
    allowBranchPush: z.boolean(),
    allowManagedPublishStage: z
      .boolean()
      .default(false)
      .describe("Must be false on initial handoff creation; Stage-2 publish unlocks via bridge_handoff_continue(intent='authorize_publish')."),
  }),
  advisoryInstructions: z
    .array(
      z.object({
        instruction: safeText(1, 1_000),
        reason: safeText(1, 1_000),
      }),
    )
    .max(30)
    .default([]),
  priorEvidence: z
    .array(
      z.object({
        claim: safeText(1, 2_000),
        sourceRef: safeText(1, 500),
      }),
    )
    .max(50)
    .default([]),
  nonBindingHints: z.array(safeText(1, 1_000)).max(20).optional(),
  acceptanceCriteria: z.array(safeText(1, 1_000)).min(1).max(30),
  delivery: ArtifactDeliverySchema.optional().describe("Required for produce_artifact and forbidden for every other mode."),
  reviewOf: ArtifactReviewTargetSchema.optional().describe("Required for review_artifact and forbidden for every other mode. Names the exact produced artifact to review."),
});

export function validateAndNormalizeEnvelope(
  input: unknown,
  defaultPublisherOwner: PublisherOwner = "remote_gated",
): HandoffEnvelopeV2 {
  const parsed = HandoffEnvelopeV2Schema.safeParse(input);
  if (!parsed.success) {
    throw new BridgeError(
      "INVALID_INPUT",
      `Invalid HandoffEnvelopeV2: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
    );
  }
  const env = parsed.data;
  const publisherOwner: PublisherOwner = env.publisherOwner ?? defaultPublisherOwner;

  // Reject silent capability/mode contradictions explicitly per RFC v0.2 Section 5.1.
  if (
    (env.mode === "publish_unchanged" || env.mode === "verify_only" || env.mode === "investigate") &&
    env.requestedCapabilities.allowCodeEdit
  ) {
    throw new BridgeError(
      "INVALID_CONTRACT_CONFLICT",
      `Mode "${env.mode}" forbids allowCodeEdit=true. Resolve the contract conflict explicitly instead of mutating capabilities silently.`,
    );
  }

  if (
    (env.mode === "publish_unchanged" || env.mode === "verify_only") &&
    !env.gitContext.expectedTreeSha &&
    !env.gitContext.pinnedSourceCommitSha
  ) {
    throw new BridgeError(
      "INVALID_CONTRACT_CONFLICT",
      `Mode "${env.mode}" requires expectedTreeSha or pinnedSourceCommitSha so the bridge can verify tree immutability.`,
    );
  }

  if (env.requestedCapabilities.allowManagedPublishStage) {
    throw new BridgeError(
      "INVALID_CONTRACT_CONFLICT",
      "allowManagedPublishStage cannot be enabled on initial handoff creation. Managed remote publishing is unlocked only in Stage 2 via bridge_handoff_continue(intent='authorize_publish') after Git object verification succeeds.",
    );
  }

  if (Boolean(env.delivery) !== (env.mode === "produce_artifact")) {
    throw new BridgeError(
      "INVALID_CONTRACT_CONFLICT",
      env.delivery ? `Mode "${env.mode}" forbids delivery.` : 'Mode "produce_artifact" requires delivery.',
    );
  }
  if (Boolean(env.reviewOf) !== (env.mode === "review_artifact")) {
    throw new BridgeError(
      "INVALID_CONTRACT_CONFLICT",
      env.reviewOf ? `Mode "${env.mode}" forbids reviewOf.` : 'Mode "review_artifact" requires reviewOf.',
    );
  }
  if (
    isArtifactMode(env.mode) &&
    (publisherOwner !== "none" ||
      env.requestedCapabilities.allowCodeEdit ||
      env.requestedCapabilities.allowBranchPush ||
      env.requestedCapabilities.receiverWriteRoots)
  ) {
    throw new BridgeError(
      "INVALID_CONTRACT_CONFLICT",
      `Mode "${env.mode}" requires publisherOwner "none", allowCodeEdit=false, allowBranchPush=false and no receiverWriteRoots.`,
    );
  }
  if (env.delivery?.kind === "file") validateDeliveryPath(env.delivery.path);
  if (
    env.mode === "review_artifact" &&
    (env.advisoryInstructions.length > 0 || env.priorEvidence.length > 0 || env.nonBindingHints?.length)
  ) {
    throw new BridgeError(
      "INVALID_CONTRACT_CONFLICT",
      "An independent review takes no advisoryInstructions, priorEvidence or nonBindingHints.",
    );
  }

  const update = env.gitContext.updatePullRequest;
  if (update) {
    const repo = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\//.exec(update.url)?.[1];
    if (repo?.toLowerCase() !== env.gitContext.repoId.toLowerCase()) {
      throw new BridgeError("INVALID_CONTRACT_CONFLICT", `updatePullRequest.url must be a pull request in ${env.gitContext.repoId}.`);
    }
    if (!env.gitContext.expectedTreeSha || publisherOwner === "none") {
      throw new BridgeError("INVALID_CONTRACT_CONFLICT", "updatePullRequest needs expectedTreeSha (the tree the pull request must end up with) and a publisher.");
    }
  }

  if (env.mode === "publish_unchanged" && publisherOwner === "none") {
    throw new BridgeError(
      "INVALID_CONTRACT_CONFLICT",
      'Mode "publish_unchanged" requires publisherOwner to be "local" or "remote_gated".',
    );
  }

  const normalizedLocked = env.gitContext.lockedPaths
    ? Array.from(new Set(env.gitContext.lockedPaths.map(normalizeLockedPath)))
    : undefined;

  return {
    ...env,
    publisherOwner,
    gitContext: {
      ...env.gitContext,
      pinnedBaseCommitSha: env.gitContext.pinnedBaseCommitSha.toLowerCase(),
      pinnedSourceCommitSha: env.gitContext.pinnedSourceCommitSha?.toLowerCase(),
      expectedTreeSha: env.gitContext.expectedTreeSha?.toLowerCase(),
      lockedPaths: normalizedLocked,
    },
  };
}

export const PreflightInputSchema = z.object({
  targetId: z.string().min(1).max(64),
  repoId: z.string().min(1).max(200).optional(),
  issueQuery: z.string().min(1).max(200).optional(),
});

export const ListSessionsInputSchema = z.object({
  targetId: safeText(1, 64),
  title: safeText(1, 200).optional(),
});

export const ListHandoffsInputSchema = z.object({
  targetId: safeText(1, 64).optional(),
  lifecycleStatus: z.enum(["running", "settled", "uncertain", "aborted", "failed"]).optional(),
  limit: z.number().int().min(1).max(200).optional(),
});

export const ReadSessionInputSchema = z
  .object({
    targetId: safeText(1, 64),
    sessionId: safeText(1, 200).optional(),
    cliSessionId: z.string().uuid().optional(),
    title: safeText(1, 200).optional(),
  })
  .refine((v) => Boolean(v.sessionId || v.cliSessionId || v.title), {
    message: "Specify sessionId, cliSessionId, or title.",
  });

export const ExistingSessionSelectorSchema = z
  .object({
    sessionId: safeText(1, 200).optional(),
    cliSessionId: z.string().uuid().optional(),
    title: safeText(1, 200).optional(),
    expectedCwd: safeText(1, 1_024).optional(),
    expectedParentSessionId: safeText(1, 200).nullable().optional(),
    expectedRootSessionId: safeText(1, 200).optional(),
    expectedRevision: safeText(1, 256).optional(),
  })
  .strict()
  .refine((v) => Boolean(v.sessionId || v.cliSessionId || v.title), {
    message: "Select an existing Claude Desktop chat by title, sessionId, or cliSessionId.",
  });

export const DesignFileInputSchema = z.union([
  safeText(1, 1_024),
  z
    .object({
      path: safeText(1, 1_024),
      kind: z.enum(["brief", "html", "image", "file"]).optional(),
      label: safeText(1, 200).optional(),
    })
    .strict(),
]);

export const DesignCanvasInputSchema = z.union([
  z.boolean(),
  z
    .object({
      enabled: z.boolean().optional(),
      title: safeText(1, 160).optional(),
      typeSlug: safeText(3, 128).optional(),
    })
    .strict(),
]);

export const ClaudeDesignTaskInputSchema = z
  .object({
    requestId: safeText(1, 128),
    title: safeText(3, 160).optional(),
    brief: safeText(1, 16_000),
    files: z.array(DesignFileInputSchema).max(64).default([]),
    workspaceRoot: safeText(1, 1_024).optional(),
    acceptanceCriteria: z.array(safeText(1, 1_000)).max(30).optional(),
    outputFiles: z.array(safeText(1, 1_024)).max(32).optional(),
    outputDirectories: z.array(safeText(1, 1_024)).max(16).optional(),
    designCanvas: DesignCanvasInputSchema.optional(),
  })
  .strict();

export const StartExistingHandoffBaseSchema = z
  .object({
    targetId: safeText(1, 64),
    existingSession: ExistingSessionSelectorSchema,
    profile: z.enum(["general", "design"]).optional(),
    designTask: ClaudeDesignTaskInputSchema.optional(),
    envelope: HandoffEnvelopeV2Schema.optional(),
    files: z.array(DesignFileInputSchema).max(64).optional(),
    workspaceRoot: safeText(1, 1_024).optional(),
    outputFiles: z.array(safeText(1, 1_024)).max(32).optional(),
    outputDirectories: z.array(safeText(1, 1_024)).max(16).optional(),
    designCanvas: DesignCanvasInputSchema.optional(),
    waitBudgetMs: WaitBudgetMsSchema.optional(),
  })
  .strict();

export const StartExistingHandoffInputSchema = StartExistingHandoffBaseSchema
  .refine((v) => Boolean(v.designTask) !== Boolean(v.envelope), {
    message: "Provide either designTask or envelope (not both).",
  })
  .refine(
    (v) => {
      if (v.profile !== "general") return true;
      const canvas = v.designTask?.designCanvas ?? v.designCanvas;
      const canvasEnabled = typeof canvas === "boolean" ? canvas : Boolean(canvas && canvas.enabled !== false);
      return !canvasEnabled;
    },
    {
      message: 'designCanvas requires profile "design" (cannot be enabled with profile "general").',
    },
  );

export const StartHandoffInputSchema = z.object({
  targetId: z.string().min(1).max(64),
  envelope: HandoffEnvelopeV2Schema,
  worktreeName: z
    .string()
    .regex(/^[a-zA-Z0-9._-]{2,64}$/)
    .optional(),
  waitBudgetMs: WaitBudgetMsSchema.optional(),
  maxAutonomousTurns: z.number().int().nonnegative().nullable().optional()
    .describe("Deprecated compatibility input. Handoffs have no turn limit."),
});

// A distinct MCP tool prevents older bridges from silently stripping an unknown capability.
export const ScopedStartInputSchema = StartHandoffInputSchema.extend({
  envelope: HandoffEnvelopeV2Schema.extend({
    requestedCapabilities: HandoffEnvelopeV2Schema.shape.requestedCapabilities.extend({
      receiverWriteRoots: HandoffEnvelopeV2Schema.shape.requestedCapabilities.shape.receiverWriteRoots.unwrap(),
    }),
  }),
});

export const AttachHandoffInputSchema = z.object({
  handoffId: z.string().min(1).max(128),
  expectedTurnId: safeText(1, 128).optional(),
  waitBudgetMs: WaitBudgetMsSchema.optional(),
});

export const InspectHandoffInputSchema = AttachHandoffInputSchema.pick({ handoffId: true, expectedTurnId: true });
export const RetryVerificationInputSchema = InspectHandoffInputSchema.pick({ handoffId: true }).extend({ turnId: safeText(1, 128) });

export const ContinueHandoffInputSchema = z.object({
  handoffId: safeText(1, 128),
  intent: z.enum(["counter_evidence_or_followup", "authorize_publish"]),
  message: safeText(1, 8_000),
  retryOfPublishTurnNumber: z.number().int().positive().optional()
    .describe("For an existing PR, name the last publish turn only after checking the target tool result confirms request validation rejected it before any publication was accepted."),
  updatedLocalRepoPath: safeText(1, 1_024)
    .optional()
    .describe("Local repository or git worktree path created mid-handoff for local object borrowing and tree verification."),
  updatedSourceCommitSha: Sha40Schema.optional(),
  updatedSourceRemoteRef: safeText(1, 256).optional(),
  updatedExpectedTreeSha: Sha40Schema.optional(),
  evidenceRefs: z
    .array(
      z.object({
        claim: safeText(1, 2_000),
        sourceRef: safeText(1, 500),
      }),
    )
    .max(30)
    .optional(),
  waitBudgetMs: WaitBudgetMsSchema.optional(),
});

export const ArtifactCommitInputSchema = z.object({
  handoffId: safeText(1, 128).describe("The produce_artifact handoff."),
  expectedTurnId: safeText(1, 128).describe("The settled producer turn whose artifact is approved."),
  expectedSha256: Sha256Schema.describe("observed.artifact.sha256 of that turn."),
  reviewHandoffId: safeText(1, 128).optional()
    .describe("A settled review_artifact handoff with verdict PASS for this exact turn and digest. Required when delivery.requireReview is true."),
});

export const VerifyGitInputSchema = z.object({
  handoffId: z.string().min(1).max(128),
  candidateRef: z.string().min(1).max(256),
  remoteUrlOrPath: z.string().min(1).optional(),
});

export const ReconcileHandoffInputSchema = z.object({
  handoffId: z.string().min(1).max(128),
  expectedTurnId: safeText(1, 128).optional(),
  reason: z.string().min(10).max(500),
});

export const AbortHandoffInputSchema = z.object({
  localOnly: z.boolean().optional(),
  handoffId: z.string().min(1).max(128),
  expectedTurnId: safeText(1, 128).optional(),
  reason: z.string().min(1).max(500).optional(),
});
