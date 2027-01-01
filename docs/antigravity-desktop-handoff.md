# Antigravity Desktop Background Handoff (`transport: "antigravity-desktop"`)

`transport: "antigravity-desktop"` delegates tasks in the background into an **already-open Antigravity Desktop App conversation** without stealing window focus, keyboard, mouse, or clipboard — and without rewriting Antigravity's `config.json` per request.

---

## 1. Architecture

Antigravity's local `product.v1.ConversationService` HTTP endpoint currently exposes `CreateConversation`, `ListConversations`, `GetConversation`, `UpdateConversation`, and `DeleteConversation`, while `agy` CLI imports desktop threads by cloning them rather than driving the live desktop tab.

To message an existing desktop conversation cleanly using Antigravity's officially documented plugin sidecar contract (`agentapi send-message <conversation_id> <prompt>`):

1. **Companion Antigravity Plugin (`plugins/clawhandoff-antigravity`):**
   - Installed once under `~/.gemini/config/plugins/clawhandoff-antigravity` via `clawhandoff antigravity-plugin install`.
   - Runs a persistent `clawhandoff-antigravity/bridge` sidecar (`sidecars/bridge/worker.mjs`) inside Antigravity Desktop App.
   - Publishes `heartbeat.json` and claims queued requests atomically (`wx` claim file before `agentapi send-message`) so worker restarts never replay an in-flight dispatch.
   - On Windows, resolves the underlying `language_server.exe` from `agentapi.bat` and invokes it with `shell: false` and `windowsHide: true` so multi-line Markdown/JSON prompts are never mangled by `cmd.exe`.
2. **Independent Mailbox, `undelivered`, Executor & Transcript Verification (`clawhandoff`):**
   - `agentapi send-message` returning exit `0` only confirms mailbox deposit.
   - `clawhandoff` independently inspects `.system_generated/messages/` (`read.json` vs `undelivered/<messageId>`), `conversation_summaries.db` (`CASCADE_RUN_STATUS_IDLE`, `not_fully_idle = 0`), `conversations/<id>.db` (executor startup errors), and `transcript_full.jsonl` (supporting multi-step tool-using turns) before settling a turn.

---

## 2. One-Time Setup

1. Install the companion Antigravity plugin:
   ```bash
   npx @mertbasar0/clawhandoff antigravity-plugin install
   ```
2. Verify the plugin is enabled in Antigravity Desktop App (**Plugins > Installed > ClawHandoff Antigravity Desktop Bridge**) and check sidecar heartbeat health:
   ```bash
   npx @mertbasar0/clawhandoff antigravity-plugin status
   ```
3. Add an `antigravity-desktop` target with explicit `allowedConversationIds` to your `clawhandoff` config:
   ```json
   {
     "targets": {
       "agy-main": {
         "transport": "antigravity-desktop",
         "targetId": "agy-main",
         "allowedConversationIds": [
           "b3780f47-7185-4306-8e3d-b20d54a0b953"
         ]
       }
     }
   }
   ```
   *(When running `clawhandoff` inside WSL2 against Windows Antigravity Desktop App, also set `"antigravityDir": "/mnt/c/Users/<WindowsUser>/.gemini/antigravity"`.)*

---

## 3. MCP & CLI Workflow

- **Preflight:** `bridge_preflight({ targetId: "agy-main" })` inspects `antigravityReadiness` (`sidecarHealthy`, `liveIdleCount`, `sendReadyCount`, per-session `pendingUndeliveredCount`, and `sendBlockedReason`).
- **List / Read allowlisted chats:** `bridge_sessions_list({ targetId: "agy-main" })` and `bridge_session_read({ targetId: "agy-main", sessionId: "<uuid>" })`.
- **Start background handoff:** `bridge_handoff_start_existing({ targetId: "agy-main", existingSession: { sessionId: "<uuid>" }, envelope: { ... } })`.
- **Multi-turn follow-up & Stage-2 publish gate:** Unlike single-turn Design Canvas tasks, `antigravity-desktop` handoffs support `bridge_handoff_continue` (`counter_evidence_or_followup` and `authorize_publish`) as well as `bridge_handoff_attach`.

---

## 4. `undelivered` Wake Stall Diagnostics

If an Antigravity Desktop conversation previously hit a provider/model initialization failure (such as an unavailable model key), `agentapi send-message` deposits the message in `.system_generated/messages/undelivered/` while the idle conversation remains dormant:

- **Pre-send guard:** If an allowlisted idle conversation already has unprocessed `undelivered` messages, `clawhandoff` blocks new sends (`sent: "no", retrySafe: true`) so messages never pile up silently.
- **Post-send diagnosis:** If a newly sent message remains `pending_undelivered` past `wakeGraceMs` (default `8000` ms) while the conversation stays idle — or if `conversations/<id>.db` records an executor construction failure — `clawhandoff` transitions the turn to `uncertain` (`ESCALATE_TO_HUMAN`, `sent: "yes", retrySafe: false`) without resending. Send one short wake message in the Antigravity Desktop tab, then call `bridge_handoff_attach` to collect the settled reply.
