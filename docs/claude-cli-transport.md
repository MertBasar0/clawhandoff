# Native Managed Claude Code CLI Transport (`transport: "claude-cli"`)

Use `transport: "claude-cli"` when the delegating assistant should **open and own a fresh native local Claude Code CLI session**, enforce `bypassPermissions` (or restricted `acceptEdits`) verified on every turn, run an unlimited multi-turn `bridge_handoff_continue` loop without interactive permission popups, and survive bridge/client restarts via a detached worker.

## Configuration

Add a `claude-cli` target directly under `targets` in `bridge-config.json`:

```json
{
  "dataDir": "/path/to/clawhandoff-state",
  "targets": {
    "claude-local-cli": {
      "targetId": "claude-local-cli",
      "transport": "claude-cli",
      "executable": "/absolute/path/to/claude",
      "cwd": "/absolute/path/to/project",
      "permissionMode": "bypassPermissions",
      "tools": ["Read", "Glob", "Grep", "Edit", "Write"],
      "model": "claude-opus-5-5",
      "effort": "medium"
    }
  }
}
```

### Defaults & security invariants

- **`permissionMode`** defaults to **`"bypassPermissions"`** (`"bypassPermissions" | "acceptEdits"`).
  - Under `"acceptEdits"`, `--restricted` is passed automatically alongside `--permission-mode acceptEdits`.
  - **One-way session pinning:** The permission mode is pinned in the handoff's route on Turn 1. Narrowing a target from `bypassPermissions` to `acceptEdits` blocks resuming an older `bypassPermissions` handoff (`INVALID_CONTRACT_CONFLICT`). Widening a target back to default `bypassPermissions` keeps older `acceptEdits` handoffs pinned to their original `acceptEdits` mode.
  - On every turn, the detached worker (`dist/claude-cli-worker.js`) verifies Claude Code's `system/init` event (`session_id === cliSessionId` and `permissionMode === pinnedPermissionMode`). Any mismatch terminates the process tree immediately and reports a `contract` failure.
- **`tools`** defaults to `["Read", "Glob", "Grep", "Edit", "Write"]` (passed via `--tools`, with `--permission-prompts none`, `--safe-mode`, `--strict-mcp-config`, and `--disable-slash-commands` enabled by default). Callers cannot widen the target's tool list or permission mode through prompt payloads.
- **Detached restart recovery:** Turns execute in a detached worker process that heartbeats `bridge-state.sqlite` (`WAL` mode). If the MCP host or caller exits mid-turn, `bridge_handoff_attach` picks up the finished reply without duplicate dispatch. Stale heartbeats transition to `uncertain` (`observed.deliveryDiagnosis.retrySafe: false`) instead of re-sending.
- **Isolated worktrees:** Supports `worktreeName` on `bridge_handoff_start` just like `gateway`, `codex`, `acp`, and `acpx`.
- **Same 14 MCP tools & Git gates:** Uses `bridge_preflight`, `bridge_handoff_start`, `bridge_handoff_attach`, `bridge_handoff_continue`, `bridge_handoff_abort`, `bridge_handoff_reconcile`, `bridge_handoffs_list`, `bridge_handoff_inspect`, and `bridge_verify_git` natively.

## Choosing between `claude-cli`, `desktop`, and `acp`/`acpx`

| Transport | Best for | Multi-turn `continue` | Popups / Permissions | Design Canvas (`Yapılar -> Tasarım`) |
| --- | --- | --- | --- | --- |
| **`claude-cli`** | Autonomous headless native Claude Code CLI sessions (code, HTML previews, file tasks) with native `--resume` persistence | Yes (unlimited) | Zero popups; defaults to verified `bypassPermissions` | **No** (host-bound `mcp__claude-artifacts__*` tools are injected only by Claude Desktop) |
| **`desktop`** (`bridge_handoff_start_existing`) | Delegating into an already-open Claude Desktop Code tab, including **Design Canvas** (`designCanvas: true`) | Single-turn per `handoffId` | Uses the open Desktop tab's permission selector (surfaces pending tool approvals in `observed.deliveryDiagnosis`) | **Yes** (`mcp__claude-artifacts__*`) |
| **`acp` / `acpx`** | Multi-harness ACP agents (`claude`, `codex`, `gemini`, `antigravity`, `cursor`, etc.) or Linux Bubblewrap `receiverWriteRoots` (`acp`) | Yes (unlimited) | ACP `permissionMode` (`approve-all` / `approve-reads` / `deny-all`) | **No** |

### Two-stage workflow with Claude Desktop Design Canvas

Every settled `claude-cli` turn returns `observed.claudeCli`:

```json
{
  "cliSessionId": "<uuid>",
  "permissionMode": "bypassPermissions",
  "verifiedInit": true,
  "desktopResumeCommand": "claude --desktop --resume <uuid>"
}
```

- **Recommended zero-touch Design Canvas workflow (persistent Desktop worker tab):** Keep one allowlisted Claude Desktop Code tab open, awakened (live `idle` peer), and set once to **Bypass permissions** in Desktop's selector. Verify readiness anytime via `bridge_preflight` (`desktopReadiness.zeroTouchDesignCanvasReadyCount > 0`). Then run Stage 1 (code, research, HTML/SVG drafts, tests) headlessly via `transport: "claude-cli"` and hand only the brief + produced local file paths to Stage 2 via `bridge_handoff_start_existing(..., designCanvas: true)` on that persistent `transport: "desktop"` target — zero per-task clicks or approval popups.
- **Manual visual inspection (`desktopResumeCommand`):** `transport: "claude-cli"` never opens or focuses the Claude Desktop window on its own. Running `observed.claudeCli.desktopResumeCommand` imports the CLI transcript into Claude Desktop for human visual review, but Claude Desktop opens imported CLI tabs dormant (`query: null` until awakened by a Desktop turn) and downgrades `bypassPermissions` to `acceptEdits` — so prefer the persistent Desktop worker tab above for automated Design Canvas publication.
