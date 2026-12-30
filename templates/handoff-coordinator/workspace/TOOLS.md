# Handoff tools

## Bridge runtime (`@mertbasar0/clawhandoff`)

Live multi-agent handoffs use the `@mertbasar0/clawhandoff` plugin (`openclaw plugins install @mertbasar0/clawhandoff`), which exposes 15 MCP tools over stdio:

- `clawhandoff__bridge_preflight` — Check `targetHealthy`, `authReady`, `browserReady`, `agentCard` (including A2A `streaming` and `extensions`), or `desktopReadiness` (live/idle and zero-touch `bypassPermissions` readiness for Claude Desktop Design Worker tabs) before starting a handoff.
- `clawhandoff__bridge_handoff_start` — Create or idempotently reattach to a durable SQLite-backed handoff (`gateway`, `browser`, `a2a`, `codex`, `acp`, `acpx`, or `claude-cli`), optionally inside an isolated `worktreeName`.
- `clawhandoff__bridge_handoff_start_scoped` — Start a write-confined Linux Bubblewrap ACP handoff (`receiverWriteRoots`), failing closed if the target cannot enforce the exact admitted roots.
- `clawhandoff__bridge_sessions_list` / `clawhandoff__bridge_session_read` — Inspect allowlisted open Claude Desktop Code chats without exposing unrelated sessions.
- `clawhandoff__bridge_handoff_start_existing` — Delegate a task (`profile: "general"` or `"design"`) and local file paths into an allowlisted existing Claude Desktop Code / Design Canvas session (`desktop`) without UI automation.
- `clawhandoff__bridge_handoff_attach` — Wait for or reconcile the active turn across restarts without duplicate dispatch.
- `clawhandoff__bridge_handoffs_list` — List durable handoffs stored in SQLite (newest first, filterable by `targetId`, `lifecycleStatus`, and `limit`) without polling remote targets.
- `clawhandoff__bridge_handoff_inspect` — Read the stored turn, saved reply, verification state, and diagnostics locally without polling or dispatching.
- `clawhandoff__bridge_retry_verification` — Retry only pending Git and PR observations for a saved reply without resending any prompt.
- `clawhandoff__bridge_handoff_continue` — Send commit-bound `counter_evidence_or_followup` or human-approved Stage-2 `authorize_publish`.
- `clawhandoff__bridge_artifact_commit` — Approve the exact artifact of a `produce_artifact` turn by SHA-256, and for `file` delivery create it under a configured delivery root without ever overwriting.
- `clawhandoff__bridge_verify_git` — Re-run checkout-free Git ancestry, tree SHA, `lockedPaths`, and pull-request reconciliation on demand.
- `clawhandoff__bridge_handoff_abort` — Cancel a remote run (`gateway`, `a2a`, `codex`, `acp`, `acpx`) or close local tracking (`localOnly: true`) safely.
- `clawhandoff__bridge_handoff_reconcile` — Close an `uncertain` turn as `failed` after verifying the target so the same handoff can continue safely.

## Local verification tools

Use `read`, `write`, `edit`, `apply_patch`, and bounded `exec` / `process` only within user-authorized scope to inspect repositories, run local platform checks requested by a remote worker, and write audit ledgers under `ledgers/`. Never store secret values in workspace files.
