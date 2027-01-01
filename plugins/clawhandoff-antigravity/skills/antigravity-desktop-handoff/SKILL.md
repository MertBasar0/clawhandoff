---
name: antigravity-desktop-handoff
description: Inspect or troubleshoot ClawHandoff background handoffs targeting allowlisted open Antigravity Desktop App conversations (`transport: "antigravity-desktop"`).
---

# ClawHandoff Antigravity Desktop Handoff

The `clawhandoff-antigravity` plugin runs the persistent `clawhandoff-antigravity/bridge` sidecar inside the Antigravity Desktop App so `@mertbasar0/clawhandoff` can send tasks to allowlisted idle Antigravity Desktop conversations in the background without stealing window focus.

## Key Operational Rules

1. **Allowlist-only:** Only conversation UUIDs listed in `allowedConversationIds` on a `transport: "antigravity-desktop"` target in `clawhandoff` config can be listed, read, or messaged.
2. **MCP workflow:**
   - Call `bridge_preflight` or `bridge_sessions_list` to check sidecar heartbeat health (`antigravityReadiness.sidecarHealthy`), conversation `liveStatus` (`idle` vs `busy`), and `pendingUndeliveredCount`.
   - Call `bridge_handoff_start_existing` with `existingSession: { sessionId: "<conversation-uuid>" }` (or unique `title`) and a `HandoffEnvelopeV2` `envelope`.
   - Use `bridge_handoff_attach` when `orchestratorDirective.action` is `POLL_ATTACH`, and `bridge_handoff_continue` for multi-turn follow-ups or Stage-2 `authorize_publish`.
3. **Handling `undelivered` wake stalls:**
   - If an idle Antigravity conversation experienced a prior model/provider startup error, `agentapi send-message` can deposit the message in `.system_generated/messages/undelivered/` without waking the conversation.
   - Do **not** resend duplicate prompts. Send one short wake message directly in that Antigravity Desktop tab to clear the stalled state, then call `bridge_handoff_attach` to collect the settled reply.
