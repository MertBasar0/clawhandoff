import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { BridgeService } from "./bridge-service.js";
import {
  AbortHandoffInputSchema,
  AttachHandoffInputSchema,
  ContinueHandoffInputSchema,
  InspectHandoffInputSchema,
  ListHandoffsInputSchema,
  ListSessionsInputSchema,
  PreflightInputSchema,
  ReadSessionInputSchema,
  ReconcileHandoffInputSchema,
  RetryVerificationInputSchema,
  StartExistingHandoffInputSchema,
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
        "Checks the configured target (OpenClaw Gateway, browser chat, A2A Agent Card, local Codex app-server, ACP agent, acpx shared runtime, or Claude Desktop Code) and optional rival PR warnings. Inspect targetHealthy/authReady (and browserReady for browser targets or agentCard for A2A targets).",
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
        "Stores the handoff before sending to an OpenClaw Gateway, browser chat, A2A endpoint, Codex app-server, ACP agent, or acpx shared runtime. `envelope.publisherOwner` defaults to `remote_gated` (or configured `defaultPublisherOwner`) unless overridden. Gateway/Codex/ACP/acpx targets support optional isolated `worktreeName`. Observes up to waitBudgetMs and returns `orchestratorDirective` separating `reported` claims from `observed` Git/PR facts.",
      inputSchema: StartHandoffInputSchema.shape,
    },
    async (args) => {
      try {
        return formatToolSuccess(await service.startHandoff(args));
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.registerTool(
    "bridge_sessions_list",
    {
      title: "List Allowlisted Existing Claude Desktop Code Sessions",
      description:
        "Lists allowlisted open Claude Desktop Code chats with exact desktopSessionId, cliSessionId, title, workspace cwd, parent/root ancestry, live status, permission mode, title uniqueness, and readiness without exposing unrelated chats.",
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
      title: "Read Allowlisted Existing Claude Desktop Code Session",
      description:
        "Reads one allowlisted Claude Desktop Code chat by sessionId, cliSessionId, or unique title. Refuses ambiguous duplicate titles with candidate details so the operator can disambiguate before sending.",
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
      title: "Start Design Handoff to Existing Claude Desktop Code Session",
      description:
        "Verifies an allowlisted open Claude Desktop Code chat by title/ID and expected workspace immediately before sending a brief and local file paths at most once. Optionally activates the official Claude Design ('Yapılar -> Tasarım', slug bcd2878f-a88d-4094-a616-8e39d8a5fd8a) artifact container inside any Desktop Code tab via designCanvas. Tracks sender acceptance, receiver turn visibility, per-file Read/HTML evidence, Design Canvas activation/publication, concrete design start, turn closure, and delivery/permission diagnostics. Never uses UI focus/keyboard/mouse/clipboard automation or broadens global permissions.",
      inputSchema: {
        targetId: z.string().min(1).max(64),
        existingSession: StartExistingHandoffInputSchema._def.schema.shape.existingSession,
        designTask: StartExistingHandoffInputSchema._def.schema.shape.designTask,
        envelope: StartExistingHandoffInputSchema._def.schema.shape.envelope,
        files: StartExistingHandoffInputSchema._def.schema.shape.files,
        workspaceRoot: StartExistingHandoffInputSchema._def.schema.shape.workspaceRoot,
        outputFiles: StartExistingHandoffInputSchema._def.schema.shape.outputFiles,
        outputDirectories: StartExistingHandoffInputSchema._def.schema.shape.outputDirectories,
        designCanvas: StartExistingHandoffInputSchema._def.schema.shape.designCanvas,
        waitBudgetMs: StartExistingHandoffInputSchema._def.schema.shape.waitBudgetMs,
      },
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
        return formatToolSuccess(await service.attachHandoff(args));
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
      description: "Reads the current turn, exact saved reply, verification status, milestones and diagnostics from the local store without polling, dispatching or using a turn.",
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
      try { return formatToolSuccess(await service.retryVerification(args)); }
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
        return formatToolSuccess(await service.continueHandoff(args));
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
        "Cancels a Gateway run, A2A task, Codex turn, ACP prompt, or acpx shared turn by its active ID, or closes an unsent turn. For submitted browser turns (or local abandonment), localOnly=true closes local tracking without stopping the remote session.",
      inputSchema: AbortHandoffInputSchema.shape,
    },
    async (args) => {
      try {
        return formatToolSuccess(await service.abortHandoff(args));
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
        return formatToolSuccess(await service.reconcileUncertainTurn(args));
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  return server;
}
