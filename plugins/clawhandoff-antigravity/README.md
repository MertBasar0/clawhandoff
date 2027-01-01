# ClawHandoff Antigravity Desktop Bridge

Companion Antigravity App plugin for `@mertbasar0/clawhandoff` (`transport: "antigravity-desktop"`).

## What It Does

Bundles a lightweight persistent sidecar (`clawhandoff-antigravity/bridge`) that executes `agentapi send-message <conversation_id> <prompt>` for explicitly allowlisted idle Antigravity Desktop conversations — without stealing window focus, keyboard, mouse, or clipboard, and without mutating Antigravity `config.json` per request.

- **At-most-once dispatch:** Every dispatch request is SHA-256 verified and atomically claimed (`wx`) before calling `agentapi send-message`. Crashed or restarted workers never replay an in-flight claim.
- **No broad permissions:** Declares no `agent_permissions` or `agentapi new-conversation` privileges; `clawhandoff` enforces explicit `allowedConversationIds` and optional `allowedWorkspaces` before enqueueing any message.
- **Post-send wake & `undelivered` verification:** `clawhandoff` independently inspects `.system_generated/messages/` (`read.json` vs `undelivered/`), `conversation_summaries.db`, and `transcript_full.jsonl` to confirm the idle conversation actually woke up and completed its turn.
