import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { BridgeService } from "./bridge-service.js";
import {
  AbortHandoffInputSchema,
  ArtifactCommitInputSchema,
  AttachHandoffInputSchema,
  ContinueHandoffInputSchema,
  InspectHandoffInputSchema,
  ListHandoffsInputSchema,
  ListSessionsInputSchema,
  PreflightInputSchema,
  ReadSessionInputSchema,
  ReconcileHandoffInputSchema,
  RetryVerificationInputSchema,
  ScopedStartInputSchema,
  StartExistingHandoffBaseSchema,
  StartHandoffInputSchema,
  VerifyGitInputSchema,
} from "./schema.js";
import { BridgeError } from "./types.js";
import { BRIDGE_VERSION } from "./version.js";

function formatToolSuccess(payload: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(payload, null, 2),
      },
    ],
  };
}

function formatToolError(err: unknown) {
  if (err instanceof BridgeError) {
    return {
      isError: true,
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(
            {
              errorCode: err.code,
              message: err.message,
              ...(err.remediation ? { remediation: err.remediation } : {}),
            },
            null,
            2,
          ),
        },
      ],
    };
  }
  return {
    isError: true,
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(
          {
            errorCode: "INTERNAL_ERROR",
            message: err instanceof Error ? err.message : String(err),
          },
          null,
          2,
        ),
      },
    ],
  };
}

export function createBridgeMcpServer(service: BridgeService): McpServer {
  const server = new McpServer({
    name: "clawhandoff",
    version: BRIDGE_VERSION,
  });

  server.registerPrompt(
    "autonomous-handoff",
    {
      title: "Autonomous Handoff & Counter-Evidence Resolution Loop",
      description:
        "Binds the local primary agent as goal owner across OpenClaw Gateway, browser, A2A, Codex, ACP, or acpx agent handoffs so intermediate objections or missing-proof requests are resolved autonomously with local evidence instead of relayed to the human.",
      argsSchema: {
        targetId: z.string().default("robo"),
        goal: z.string(),
      },
    },
    ({ targetId, goal }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              `You are the local Goal Owner orchestrating target "${targetId}" to complete: ${goal}`,
              "",
              "Mandatory Autonomous Loop Contract:",
              "1. Resolve moving Git refs (`origin/main`, branch names) to exact 40-char commit SHAs before calling `bridge_handoff_start`.",
              "2. Use `publisherOwner: \"remote_gated\"` by default whenever a pull request is part of the goal (or omit `publisherOwner` to inherit the bridge's `remote_gated` default) so the remote agent publishes through the two-step verified gate under its managed identity. Include any contributor `Co-authored-by:` trailer requirement in Stage 1 before the commit SHA is locked. Use `\"none\"` when no PR is requested, or `\"local\"` only when explicitly configured or requested by the user.",
              "3. Never act as a passive message courier. When `orchestratorDirective.action` is:",
              "   - `POLL_ATTACH`: call `bridge_handoff_attach` (do not start a second session).",
              "   - `CONTINUE_AUTONOMOUSLY`: inspect `reported.blockers` against local commits, builds, and tests. If the objection is a false premise or already satisfied, cite commit-bound proof via `bridge_handoff_continue`. If a genuine in-scope gap exists, fix/test locally (passing `updatedLocalRepoPath` if a worktree was created mid-handoff), push the updated ref, and call `bridge_handoff_continue` without pausing to ask the human.",
              "   - `AUTHORIZE_REMOTE_PUBLISH`: `observed` Git verification passed; call `bridge_handoff_continue(intent='authorize_publish')` to unlock Stage-2 managed PR creation for the exact verified commit.",
              "   - `AUTHORIZE_ARTIFACT_COMMIT` (`produce_artifact` handoffs): if `reason` says a review is required, first start a `review_artifact` handoff with `reviewOf` set to this turn and digest and the same `outcome` and `acceptanceCriteria`. On `REVISE`, send the defects back with `bridge_handoff_continue` and review the new artifact (at most 3 rounds, then ask the user). On `PASS`, call `bridge_artifact_commit`.",
              "   - `COMPLETE`: present the result and distinguish observed facts from reported checks. `PUBLISH_LOCALLY`: the authorized local owner acts on the exact verified commit. `ESCALATE_TO_HUMAN`: report the specific unresolved decision or blocker.",
              "   - `RESTORE_BROWSER` (browser targets): relay the concrete step in `reason` (for example restarting Chrome) to the user, then call `bridge_handoff_attach` again. Nothing is resent. `orchestratorDirective.condition` names the browser state.",
            ].join("\n"),
          },
        },
      ],
    }),
  );

  server.registerTool(
    "bridge_preflight",
    {
      title: "Bridge Preflight Check",
      description:
        "Checks the configured target (OpenClaw Gateway, browser chat, A2A Agent Card, local Codex app-server, ACP agent, acpx shared runtime, native Claude CLI, Claude Desktop Code, or Antigravity Desktop App) and optional rival PR warnings. Inspect targetHealthy/authReady (plus browserReady for browser targets, agentCard for A2A targets, desktopReadiness for Claude Desktop targets, or antigravityReadiness for Antigravity Desktop targets).",
      inputSchema: PreflightInputSchema.shape,
    },
    async (args) => {
      try {
        return formatToolSuccess(await service.preflight(args));
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.registerTool(
    "bridge_handoff_start",
    {
      title: "Start Durable Agent Handoff",
      description:
        "Stores the handoff before sending to an OpenClaw Gateway, browser chat, A2A endpoint, Codex app-server, ACP agent, acpx shared runtime, or native Claude Code CLI (`claude-cli`). `envelope.publisherOwner` defaults to `remote_gated` (or configured `defaultPublisherOwner`) unless overridden. Gateway/Codex/ACP/acpx/claude-cli targets support optional isolated `worktreeName`. Observes up to waitBudgetMs and returns `orchestratorDirective` separating `reported` claims from `observed` Git/PR facts. The opt-in modes `produce_artifact` and `review_artifact` (claude-cli only) return an exact artifact for `bridge_artifact_commit` instead of editing files.",
      inputSchema: StartHandoffInputSchema.shape,
    },
    async (args) => {
      try {
        return formatToolSuccess(service.withoutRawArtifactReply(await service.startHandoff(args)));
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.registerTool(
    "bridge_handoff_start_scoped",
    {
      title: "Start a Receiver-Confined Handoff",
      description:
        "Requires matching operator-approved `receiverWriteRoots` enforced by the offline Linux Bubblewrap ACP receiver (`transport: \"acp\"`). For write-scoped tasks always require this exact tool and never fall back to unscoped dispatch.",
      inputSchema: ScopedStartInputSchema.shape,
    },
    async (args) => {
      try {
        return formatToolSuccess(service.withoutRawArtifactReply(await service.startHandoff(args)));
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.registerTool(
    "bridge_sessions_list",
    {
      title: "List Allowlisted Existing Desktop Sessions",
      description:
        "Lists allowlisted open Claude Desktop Code (`transport: \"desktop\"`) or Antigravity Desktop App (`transport: \"antigravity-desktop\"`) chats with exact sessionId/conversationId, title, workspace cwd, live status, uniqueness, pending undelivered count, and readiness without exposing unrelated chats.",
      annotations: { readOnlyHint: true },
      inputSchema: ListSessionsInputSchema.shape,
    },
    async (args) => {
      try {
        return formatToolSuccess(await service.listSessions(args));
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.registerTool(
    "bridge_session_read",
    {
      title: "Read Allowlisted Existing Desktop Session",
      description:
        "Reads one allowlisted Claude Desktop Code or Antigravity Desktop App chat by sessionId (conversation UUID for Antigravity), cliSessionId (Claude), or unique title. Refuses ambiguous duplicate titles with candidate details so the operator can disambiguate before sending.",
      annotations: { readOnlyHint: true },
      inputSchema: {
        targetId: z.string().min(1).max(64),
        sessionId: z.string().min(1).max(200).optional(),
        cliSessionId: z.string().uuid().optional(),
        title: z.string().min(1).max(200).optional(),
      },
    },
    async (args) => {
      try {
        const parsed = ReadSessionInputSchema.parse(args);
        return formatToolSuccess(await service.readSession(parsed));
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.registerTool(
    "bridge_handoff_start_existing",
    {
      title: "Start Handoff to Existing Desktop Session",
      description:
        "Verifies an allowlisted open Claude Desktop Code (`transport: \"desktop\"`) or Antigravity Desktop App (`transport: \"antigravity-desktop\"`) chat by title/ID and expected workspace immediately before sending a task in the background at most once. Pass `envelope` for general code/research/coordination handoffs (both Claude and Antigravity; Antigravity also supports multi-turn `bridge_handoff_continue`), or `designTask` / `profile: \"design\"` for Claude Design Canvas workflows. Never uses UI focus/keyboard/mouse/clipboard automation.",
      inputSchema: StartExistingHandoffBaseSchema.shape,
    },
    async (args) => {
      try {
        return formatToolSuccess(await service.startExistingHandoff(args));
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.registerTool(
    "bridge_handoff_attach",
    {
      title: "Attach & Reconcile Handoff",
      description:
        "Reconnects to an existing `handoffId` (including existing Claude Desktop design handoffs) after waitBudgetMs expiry, network interruption, or process restart without spawning a duplicate run, resending a message, or creating a duplicate PR.",
      inputSchema: AttachHandoffInputSchema.shape,
    },
    async (args) => {
      try {
        return formatToolSuccess(service.withoutRawArtifactReply(await service.attachHandoff(args)));
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.registerTool(
    "bridge_handoffs_list",
    {
      title: "List Stored Handoffs",
      description:
        "Lists durable handoffs recorded in the local SQLite store, newest first, with lifecycle status, transport, latest turn/dispatch state, pending verification flag, latest directive action, and PR publication state. Supports optional filtering by targetId, lifecycleStatus, and limit (default 50, max 200).",
      annotations: { readOnlyHint: true },
      inputSchema: ListHandoffsInputSchema.shape,
    },
    async (args) => {
      try {
        return formatToolSuccess(service.listHandoffs(args));
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.registerTool(
    "bridge_handoff_inspect",
    {
      title: "Read Stored Handoff Turn",
      description: "Reads the current turn, exact saved reply, verification status, milestones and diagnostics from the local store without polling, dispatching or using a turn. For `produce_artifact` handoffs it also returns the exact `artifactText`.",
      annotations: { readOnlyHint: true },
      inputSchema: InspectHandoffInputSchema.shape,
    },
    async (args) => {
      try { return formatToolSuccess(service.inspectHandoff(args)); }
      catch (err) { return formatToolError(err); }
    },
  );

  server.registerTool(
    "bridge_retry_verification",
    {
      title: "Retry Verification of a Saved Reply",
      description: "Retries only the pending Git and PR observations for the exact handoff and turn. Does not resend the prompt or authorize publication.",
      inputSchema: RetryVerificationInputSchema.shape,
    },
    async (args) => {
      try { return formatToolSuccess(service.withoutRawArtifactReply(await service.retryVerification(args))); }
      catch (err) { return formatToolError(err); }
    },
  );

  server.registerTool(
    "bridge_handoff_continue",
    {
      title: "Continue Handoff or Authorize Stage-2 Publish",
      description:
        "Sends counter-evidence, updated pinned Git coordinates (`updatedSourceCommitSha`, `updatedSourceRemoteRef`, `updatedLocalRepoPath`), or Stage-2 `authorize_publish` approval into the same remote session (`single-flight` serialized).",
      inputSchema: ContinueHandoffInputSchema.shape,
    },
    async (args) => {
      try {
        return formatToolSuccess(service.withoutRawArtifactReply(await service.continueHandoff(args)));
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.registerTool(
    "bridge_artifact_commit",
    {
      title: "Approve and Deliver an Exact Artifact",
      description:
        "Approves the exact artifact of a settled `produce_artifact` turn by its SHA-256. With `delivery.kind: \"file\"` it creates the file under the operator's delivery root and never overwrites an existing one. With `sealed_only` it returns the approved bytes as `artifactText` and performs no side effect. Refuses a digest that any review marked `REVISE`, and requires a toolless `PASS` in `reviewHandoffId` when the contract sets `requireReview`. Repeating a completed commit returns the same receipt with `replayed: true`.",
      annotations: { destructiveHint: true },
      inputSchema: ArtifactCommitInputSchema.shape,
    },
    async (args) => {
      try {
        return formatToolSuccess(service.withoutRawArtifactReply(await service.commitArtifact(args)));
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.registerTool(
    "bridge_verify_git",
    {
      title: "Checkout-Free Git Object Verification",
      description:
        "Fetches a candidate Git ref into an isolated bare mirror without checkout or hooks, verifying `pinnedBaseCommitSha` ancestry, `expectedTreeSha`, and `lockedPaths` since the pinned source commit (or base when no source is supplied).",
      inputSchema: VerifyGitInputSchema.shape,
    },
    async (args) => {
      try {
        return formatToolSuccess(await service.verifyGit(args));
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.registerTool(
    "bridge_handoff_abort",
    {
      title: "Abort Remote Handoff Run",
      description:
        "Cancels a Gateway run, A2A task, Codex turn, ACP prompt, acpx shared turn, or detached Claude CLI worker by its active ID, or closes an unsent turn. For submitted browser turns (or local abandonment), localOnly=true closes local tracking without stopping the remote session.",
      inputSchema: AbortHandoffInputSchema.shape,
    },
    async (args) => {
      try {
        return formatToolSuccess(service.withoutRawArtifactReply(await service.abortHandoff(args)));
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.registerTool(
    "bridge_handoff_reconcile",
    {
      title: "Close an Uncertain Handoff Turn",
      description:
        "Closes the latest turn of a handoff stuck in `uncertain` as failed, so the same handoff and remote session can continue. Attaches first; refuses publish turns, handoffs with a publication record, and update-PR handoffs whose pull request moved. Requires the operator's reason (what was checked on the target). Unlike abort, the handoff stays open.",
      inputSchema: ReconcileHandoffInputSchema.shape,
    },
    async (args) => {
      try {
        return formatToolSuccess(service.withoutRawArtifactReply(await service.reconcileUncertainTurn(args)));
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  return server;
}
