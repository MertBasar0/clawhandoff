# Existing Claude Desktop Code Design Handoff

Clawhandoff can delegate a design task with a brief and local file paths directly into an existing, allowlisted Claude Desktop Code conversation without activating windows or using keyboard, mouse, or clipboard automation.

## Configuration

Add a `desktop` (`provider: "claude"`) target to your bridge JSON config:

```json
{
  "dataDir": "E:\\isolated-design-handoff\\state",
  "targets": {
    "claude-design": {
      "transport": "desktop",
      "provider": "claude",
      "targetId": "claude-design",
      "allowedSessionIds": [
        "local_<desktop-session-uuid-A>",
        "local_<desktop-session-uuid-B>"
      ],
      "sessionDirectory": "C:\\Users\\<user>\\AppData\\Local\\Claude-Data\\claude_<pkg>\\claude-code-sessions",
      "transcriptDirectories": [
        "C:\\Users\\<user>\\.claude\\projects"
      ],
      "executable": "C:\\Users\\<user>\\AppData\\Local\\Claude-Data\\claude_<pkg>\\claude-code\\<version>\\<hash>\\claude.exe",
      "controlDirectory": "E:\\isolated-design-handoff\\control"
    }
  }
}
```

## MCP Workflow

1. Check readiness with `bridge_preflight` (`desktopReadiness` reports `allowlistedCount`, `liveIdleCount`, `sendReadyCount`, `zeroTouchDesignCanvasReadyCount`, and per-session `liveStatus`, `permissionMode`, `inboundPolicy`, and `zeroTouchDesignCanvasReady`):
   ```json
   {
     "tool": "bridge_preflight",
     "arguments": { "targetId": "claude-design" }
   }
   ```
   For zero-touch **Design Canvas** handoffs (including Stage 2 after headless `transport: "claude-cli"` work), keep one dedicated allowlisted Claude Desktop Code tab awakened (live `idle` peer) with its Desktop permission selector set to **Bypass permissions** so `desktopReadiness.zeroTouchDesignCanvasReadyCount >= 1`.
2. Discover allowlisted open chats and verify unique title, full `sessionId`/`cliSessionId`, workspace `cwd`, `permissionMode`, and `canSend`:
   ```json
   {
     "tool": "bridge_sessions_list",
     "arguments": { "targetId": "claude-design" }
   }
   ```
3. Optional single-chat inspection (fails closed if a title collides):
   ```json
   {
     "tool": "bridge_session_read",
     "arguments": { "targetId": "claude-design", "title": "My Design Chat" }
   }
   ```
4. Start the durable design handoff (verifies full ID, title uniqueness, expected workspace, and live idle state immediately before sending once):
   ```json
   {
     "tool": "bridge_handoff_start_existing",
     "arguments": {
       "targetId": "claude-design",
       "existingSession": {
         "title": "My Design Chat",
         "sessionId": "local_<desktop-session-uuid-A>",
         "cliSessionId": "<cli-session-uuid-A>",
         "expectedCwd": "E:\\workspace\\design"
       },
       "designTask": {
         "requestId": "design-20261210-01",
         "brief": "Inspect the brief, HTML source, and PNG references, then propose the first concrete layout change.",
         "files": [
           { "path": "E:\\workspace\\design\\brief.md", "kind": "brief", "label": "Primary brief" },
           "E:\\workspace\\design\\preview\\hud.html",
           "E:\\workspace\\design\\designs\\design-1.png",
           "E:\\workspace\\design\\designs\\design-2.png",
           "E:\\workspace\\design\\captures\\hud-1.png",
           "E:\\workspace\\design\\captures\\hud-2.png"
         ],
         "acceptanceCriteria": [
           "Inspect all referenced files before deciding layout changes."
         ],
         "outputFiles": [
           "E:\\workspace\\design\\output\\hud-draft.svg"
         ],
         "outputDirectories": [
           "E:\\workspace\\design\\output"
         ]
       },
       "waitBudgetMs": 15000
     }
   }
   ```
5. Re-attach at any time (including from a restarted process) without resending:
   ```json
   {
     "tool": "bridge_handoff_attach",
     "arguments": { "handoffId": "hoff_<id>", "waitBudgetMs": 15000 }
   }
   ```

## CLI Workflow

```powershell
npx clawhandoff sessions-list --config bridge.json --target claude-design
npx clawhandoff session-read --config bridge.json --target claude-design --title "My Design Chat"
npx clawhandoff claude-design-send --config bridge.json --task design-task.json --wait-ms 15000
npx clawhandoff handoff-attach --config bridge.json --handoff-id hoff_<id> --wait-ms 15000
npx clawhandoff handoff-inspect --config bridge.json --handoff-id hoff_<id>
```

Inline flags on `claude-design-send` also accept `--criterion <text>`, `--output-file <path>`, `--output-dir <dir>` (repeatable), plus `--design-canvas`, `--design-canvas-title <title>`, and `--design-canvas-slug <slug>` to wake the official Claude Design (`Yapılar -> Tasarım`, default slug `bcd2878f-a88d-4094-a616-8e39d8a5fd8a`) container inside any ordinary Claude Desktop Code tab.

## Activating the Claude Design (`Yapılar -> Tasarım`) Container in Any Desktop Tab

Every Claude Desktop Code tab carries the deferred `mcp__claude-artifacts__*` tools, even when the tab was opened as an ordinary Code session rather than from the **Artifacts -> Design** (`Yapılar -> Tasarım`) template card. Setting `designTask.designCanvas: true` (or `{ enabled: true, title?: "...", typeSlug?: "..." }`, or passing `--design-canvas` on the CLI):

1. Injects the official Design container bootstrap instructions (`ToolSearch` + `mcp__claude-artifacts__create_from_type` with slug `bcd2878f-a88d-4094-a616-8e39d8a5fd8a`) into the compiled handoff prompt.
2. Verifies same-turn tool-result evidence under `milestones.designCanvas` (`containerCreated`, `filesPublished`, `artifactSlug`, `artifactUrl`, `version`, `publishedFilesCount`, `createToolUseId`, `publishToolUseId`).
3. Detects when the target chat pauses on an interactive Claude Desktop MCP tool permission prompt (`pendingApprovalToolName`, `missingEvidence: ["awaiting_desktop_mcp_tool_permission"]`) or any generic tool approval prompt (`pendingToolApproval`, `missingEvidence: ["awaiting_desktop_tool_permission:<toolName>"]`, projected into `observed.deliveryDiagnosis.category = "permission"`) and guides the operator to approve/deny in that chat tab and re-attach without resending.
4. Treats a verified same-turn `mcp__claude-artifacts__publish_files` or `mcp__claude-artifacts__edit_version` result on the Design Canvas as concrete `designStarted` evidence (`basis: "canvas_output"`), while an empty `create_from_type` scaffold call alone does not inflate `designStarted`.

> **Need fresh multi-turn autonomous Claude Code sessions without Desktop popups?** Use [`transport: "claude-cli"`](claude-cli-transport.md) instead of `transport: "desktop"`. Note that `mcp__claude-artifacts__*` (Design Canvas) tools are host-bound to Claude Desktop and are only available inside open Claude Desktop Code tabs.

## Idempotency & Contract Equality

Each existing-chat design handoff tracks one native Claude turn. Use `bridge_handoff_attach` to observe that turn after a disconnect. To send a follow-up design brief to the same chat, start a new handoff with a new `requestId`.

Repeating `requestId` (either concurrently in-flight or after reopening SQLite from another process) is idempotent **only** when every field shaping the dispatched prompt and task contract matches identically: target, chat binding, `workspaceRoot`, `taskTitle`, `brief`, every file's canonical path + `kind` + `label`, `acceptanceCriteria`, `outputFiles`, `outputDirectories`, and `designCanvas`. Any mismatch throws `INVALID_CONTRACT_CONFLICT` without sending a second message. Legacy persisted records that lack complete prompt-contract fields cannot be matched by new `startExistingHandoff` calls and remain inspectable/trackable directly via `bridge_handoff_attach({ handoffId })`.

## Observed Milestones & Diagnostics

Every `observed.claudeDesign` report separates five independent observations:

1. `milestones.senderAccepted`: verified `SendMessage` receipt (`providerMessageId`) or transcript-recovered peer message ID.
2. `milestones.requestVisibleInReceiver`: exact peer envelope row (`origin.kind = "peer"`, `verifiedLocal = true`, `fromMode = "prompting"`) in the target session transcript.
3. `milestones.filesOpened`: per-file recipient tool evidence (`verifiedCount/totalCount`). Only successful same-turn tool results in the exact target session matching the canonical file path count. Failed `Read` calls, other turns, same-named files in other folders, and model text claims ("okudum") do not increment the counter. HTML source reads (`html_source_read`, `htmlRendered: false`) are distinguished from rendered page views (`html_rendered_view`, `htmlRendered: true`).
4. `milestones.designStarted`: requires **either**:
   - **An adopted concrete same-turn design decision** (`structured_design_decision` or `design_decision`) naming a concrete UI element, affirmative layout/design action, and spatial/structural placement in the matched target turn (acknowledgments like *"Aldım, başlıyorum."*, indecision like *"Karar: Panel için henüz karar vermedim."*, questions like *"Paneli sola mı taşısak?"*, negated actions, and earlier turns never qualify); **or**
   - **A verified task-associated same-turn `first_output`** (`Write` / `Edit` / `MultiEdit` / `NotebookEdit` with `is_error !== true`).
   - **Output-association rule (`first_output`)**: a write counts as `first_output` **only** when its canonical path resides inside `workspaceRoot` **and** matches either an explicit `designTask.outputFiles` path or a file strictly inside a dedicated `designTask.outputDirectories` subdirectory (proper subdirectory of `workspaceRoot`). Writes outside the workspace, writes to unrelated workspace paths such as `notes/status.txt`, pre-existing drafts on disk, and failed `Write` calls never set `designStarted=true` (they are recorded under `designStarted.ignoredOutputs`).
5. `milestones.turnClosed` requires a verified terminal `end_turn` response, clean `stop_hook_summary`, and Desktop `completedTurns` commit. The observer accepts a single intervening `prompt_snapshot` on the same answer chain. After automatic compaction it follows the preserved segment only when the connected head and tail, summary anchor, peer prompt IDs and turn position agree. An internal companion note can continue a thinking-only response within that prompt.

When the receiver appends during a read, the observer retries up to twice on the same file descriptor and verifies the prefix on each retry. Persistent instability, a changed prefix or invalid records still block verification. Use `bridge_handoff_attach` on the original handoff. A stable observation of the same peer message can restore an uncertain turn to running or confirm its completion without sending again.

## Delivery, Transport, and Claude Desktop Permission Diagnostics

Every `diagnosis` separates **sender transport state** (`diagnosis.senderTransport`) from **receiver delivery outcome** (`diagnosis.deliveryOutcome`):

- `local_pre_send_refusal`: proven unsent before `SendMessage` (`deliveryOutcome.status = "confirmed_unsent"`).
- `sender_transport_error`: sender network/TLS/request error (`provider_connection`, `provider_tls_error`, `provider_request_timeout`) fenced **before** grant (`deliveryOutcome.status = "confirmed_unsent"`).
- `provider_explicit_rejection`: explicit provider/recipient rejection (`deliveryOutcome.status = "confirmed_unsent" | "rejected_by_provider"`).
- `provider_reported_timeout`: emitted **only** when the provider explicitly reports a `SendMessage` delivery timeout (`provider_send_timeout`) for that dispatch. Connection and TLS certificate errors are **never** classified as `provider_reported_timeout`.
- `delivery_outcome_unknown`: sender crossed the grant boundary without a confirmed receipt or receiver transcript row (including post-grant `provider_connection` / `provider_tls_error`); `senderTransport` reports the exact transport/TLS error while `deliveryOutcome.status = "uncertain"`, and automatic resend is blocked.
- `observed_permission_refuse`: sender accepted the message, and explicit `crossSessionInbound="refuse"` is observed on the target chat (`permissionAssessment.status = "explicit_refuse"`).
- `observed_permission_hold`: sender accepted the message, and explicit `crossSessionInbound="hold"` is observed on the target chat (`permissionAssessment.status = "explicit_hold"`).
- `observed_permission_mismatch`: sender accepted the message, and default mode-class mismatch (`permissionMode="bypassPermissions"` with `crossSessionInbound="unset"` against the prompting sender) is observed (`permissionAssessment.status = "default_mode_mismatch"`).
- `awaiting_receiver_delivery`: sender accepted the message, no refusal/hold/mismatch is observed in target metadata or project settings (`permissionAssessment.status = "possible_unconfirmed"`), and observer `waitBudgetMs` elapsed without assuming refusal or drop (`providerDroppedAssumed = false`).

> **Claude Desktop inbound-approval note:** Per Anthropic's cross-session messaging behavior, the Claude Desktop app cannot display the CLI's interactive inbound-message approval dialog. Clawhandoff therefore never directs operators to click an approval popup in Claude Desktop and never recommends broadening global user permissions; instead it reports the target chat, observed permission state, supported per-chat/project-local action for that chat, and the exact `handoff-attach` command to keep tracking the original `handoffId` without resending.
