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

1. Discover allowlisted open chats and verify unique title, full `sessionId`/`cliSessionId`, workspace `cwd`, `permissionMode`, and `canSend`:
   ```json
   {
     "tool": "bridge_sessions_list",
     "arguments": { "targetId": "claude-design" }
   }
   ```
2. Optional single-chat inspection (fails closed if a title collides):
   ```json
   {
     "tool": "bridge_session_read",
     "arguments": { "targetId": "claude-design", "title": "My Design Chat" }
   }
   ```
3. Start the durable design handoff (verifies full ID, title uniqueness, expected workspace, and live idle state immediately before sending once):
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
           "E:\\workspace\\design\\brief.md",
           "E:\\workspace\\design\\preview\\hud.html",
           "E:\\workspace\\design\\designs\\design-1.png",
           "E:\\workspace\\design\\designs\\design-2.png",
           "E:\\workspace\\design\\captures\\hud-1.png",
           "E:\\workspace\\design\\captures\\hud-2.png"
         ]
       },
       "waitBudgetMs": 15000
     }
   }
   ```
4. Re-attach at any time (including from a restarted process) without resending:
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

## Observed Milestones & Diagnostics

Every `observed.claudeDesign` report separates five independent observations:

1. `milestones.senderAccepted`: verified `SendMessage` receipt (`providerMessageId`) or transcript-recovered peer message ID.
2. `milestones.requestVisibleInReceiver`: exact peer envelope row (`origin.kind = "peer"`, `verifiedLocal = true`, `fromMode = "prompting"`) in the target session transcript.
3. `milestones.filesOpened`: per-file recipient tool evidence (`verifiedCount/totalCount`). Only successful same-turn tool results in the exact target session matching the canonical file path count. Failed `Read` calls, other turns, same-named files in other folders, and model text claims ("okudum") do not increment the counter. HTML source reads (`html_source_read`, `htmlRendered: false`) are distinguished from rendered page views (`html_rendered_view`, `htmlRendered: true`).
4. `milestones.designStarted`: requires a concrete same-turn design decision or verified same-turn output (`Write`/`Edit`). Acknowledgments ("Aldım", "Başlıyorum"), read-only turns, or pre-existing files never satisfy this milestone.
5. `milestones.turnClosed`: requires a verified terminal `end_turn` response, clean `stop_hook_summary`, and Desktop `completedTurns` commit.

When delivery is refused, waiting, or uncertain, `diagnosis.category` separates:
- `local_pre_send_refusal` (proven unsent before `SendMessage`)
- `provider_explicit_rejection` (explicit provider/recipient rejection)
- `observed_permission_mismatch` (observed `bypassPermissions` vs prompting sender or `crossSessionInbound: "hold" | "refuse"`)
- `provider_reported_timeout` (explicit provider timeout)
- `delivery_outcome_unknown` (outcome unknown after dispatch boundary; automatic resend is blocked)
- `awaiting_receiver_delivery` (sender accepted and observer wait elapsed; never assumes the provider dropped the message)
