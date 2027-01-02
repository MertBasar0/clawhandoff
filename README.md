# clawhandoff

`clawhandoff` connects a local assistant (Claude Code, Codex, Gemini CLI, Cursor, Copilot, OpenClaw, or any MCP client) to specialist coding and design agents over **OpenClaw Browser**, **OpenClaw Gateway**, **Agent2Agent (`a2a`)**, **Codex (`codex app-server --stdio`)**, **Agent Client Protocol (`acp`)**, optional **`acpx` shared runtime (`acpx`)**, **native managed Claude Code CLI (`claude-cli`)**, **existing Claude Desktop Code & Design Canvas (`desktop`)**, or **existing Antigravity Desktop App conversations (`antigravity-desktop`)**. Suppose a remote Linux agent asks for a Windows test it cannot run, your local Claude Code hands an isolated implementation slice to Codex or an A2A service, or you delegate a background task into an open Claude Desktop or Antigravity Desktop tab: your primary assistant runs the local check, sends commit-bound evidence back into the same session, and verifies the reply. The bridge records each turn in SQLite and independently verifies Git commits, locked paths, design artifacts, and pull requests before publication.

[Guided browser quickstart](docs/quickstart.md) · [Managed Claude CLI (`claude-cli`)](docs/claude-cli-transport.md) · [Claude Desktop Code & Design handoff](docs/claude-design-handoff.md) · [Antigravity Desktop handoff (`antigravity-desktop`)](docs/antigravity-desktop-handoff.md) · [Receiver write scope](docs/receiver-write-scope.md) · [Claude receiver hook](docs/claude-receiver-hook.md) · [Architecture and protocol (RFC v0.2)](docs/RFC-v0.2.md) · [Local orchestrator skill](skills/autonomous-handoff/SKILL.md) · [Releasing](docs/releasing.md)

Windows users can enable [foreground observation](docs/foreground-observation.md) on either desktop target. Set `observeForeground` to `true` to record focus changes during a turn while continuing to work in other windows. A separate result reports whether the observation covered the turn.

## Where `clawhandoff` fits alongside `acpx` and `A2A`

`clawhandoff` is a **verified handoff and reconciliation layer** exposed over MCP — not a competitor to local ACP session runners like [`acpx`](https://github.com/openclaw/acpx):

| Layer | Responsibility | Where it lives |
| --- | --- | --- |
| **Verified multi-surface handoff (North & Verification)** | MCP server, write-ahead SQLite idempotency (`requestId`), `reported` vs `observed` Git/artifact verification, two-step publish gates, plus non-ACP targets (A2A, Chrome/Robo web chat, Claude Desktop Design Canvas, Gateway WS, native Codex app-server) | **`clawhandoff`** |
| **Peer-to-peer remote delegation** | Agent Card discovery, long-running remote tasks across hosts/languages | **`A2A`** (consumed by `clawhandoff` `"a2a"` transport) |
| **Local ACP harness runtime (South)** | Spawning & managing local ACP coding-agent subprocesses, persistent queue owners, and shared journals | **`acpx`** (optional dynamic `"acpx"` transport) or built-in zero-dep `"acp"` transport |

### Core Responsibility Boundary (Facts vs. Domain Judgment)

`clawhandoff` stays strictly domain-agnostic in its core transport and ledger layer:

| Question | Owner |
| --- | --- |
| Did the exact request reach the intended target or existing chat? | **`clawhandoff` core** (target binding, delivery receipt, session/turn identity) |
| Did crash/restart recovery prevent duplicate dispatch? | **`clawhandoff` core** (write-ahead SQLite idempotency + attach reconciliation) |
| Did the remote turn close, what is the raw reply, and what observable tool/file/Git events occurred? | **`clawhandoff` core** (observed turn closure, Read/Write evidence, checkout-free Git SHA/tree checks) |
| If blocked or waiting, why and what operator action is needed? | **`clawhandoff` core** (structured pre-send refusal / permission / auth / transport diagnosis) |
| Is the output *good enough* for a specific domain (e.g., "did design start?", "did project-specific tests pass?")? | **Calling orchestrator or optional `ArtifactVerifier` profile** (e.g., `profile: "design"` in `src/verifiers/claude-design.ts`) |

For existing **Claude Desktop Code** sessions (`bridge_handoff_start_existing`), pass `envelope` (default `profile: "general"`) for ordinary code/research/coordination tasks that settle strictly on verified turn closure and observed file/tool facts, or pass `designTask` / `profile: "design"` (with optional `designCanvas`) when you explicitly want the Claude Design verifier profile.

## Install from ClawHub (OpenClaw)

Install the MCP bridge plugin, standalone skill, or the **Handoff Coordinator** agent template directly from ClawHub:

```sh
# Install the OpenClaw plugin (registers the clawhandoff stdio MCP server + skill)
openclaw plugins install @mertbasar0/clawhandoff

# Create a dedicated Handoff Coordinator agent from the Focus Week Template
openclaw agents add --template @mertbasar0/handoff-coordinator

# Or install the standalone orchestrator skill
clawhub install autonomous-handoff
```

## Install from npm (any MCP client)

Use `@mertbasar0/clawhandoff` directly from npm with Claude Code, Codex, Cursor, Antigravity, Gemini CLI, or any stdio MCP client (Node.js 22.13+):

```sh
# Run on demand
npx -y @mertbasar0/clawhandoff --config /path/to/bridge-config.json

# Or install globally
npm install -g @mertbasar0/clawhandoff
clawhandoff --config /path/to/bridge-config.json
```

## Build from source

Install Node.js 22.13 or newer, pnpm and Git 2.38 or newer. Clone the repository and build the server.

```sh
git clone https://github.com/MertBasar0/clawhandoff.git
cd clawhandoff
pnpm install --frozen-lockfile
pnpm run build
node -p "process.execPath"
```

To try the handoff loop without a Team account, use the [local acceptance exercise](#test-the-loop-locally) after building.

The build creates `dist/cli.js`. Keep the printed absolute Node path for your MCP client configuration.

## Configure a target

| Choose | What it does | What you need |
| --- | --- | --- |
| Browser (`"browser"`) | Uses a specific, existing Robo conversation. Messages appear in its ordinary Team history. | The exact chat URL, your signed-in Chrome profile and [Chrome DevTools MCP](https://github.com/ChromeDevTools/chrome-devtools-mcp) with explicit page IDs and structured output (tested with 1.11.0). |
| Gateway (`"gateway"`) | Creates a dedicated OpenClaw agent session over RPC. Supports named worktrees and cancellation by run ID. | An OpenClaw CLI with access to the Gateway. Cloudflare Access targets also need `cloudflared`. |
| Agent2Agent (`"a2a"`) | Connects to any A2A v1.0 or v0.3 HTTP/JSON-RPC agent via Agent Card discovery (`/.well-known/agent-card.json` or `/.well-known/agent.json`), SSE streaming (`SendStreamingMessage` / `SubscribeToTask` or `message/stream` / `tasks/resubscribe`) with mid-stream recovery and poll fallback, `A2A-Extensions` / `X-A2A-Extensions` negotiation (including `urn:clawhandoff:verified-handoff:v1`), `contextId` multi-turn continuity, `TASK_STATE_INPUT_REQUIRED` objection routing, and `CancelTask`. | Target HTTP(S) base URL and optional `streaming`, `requestedExtensions` / `requiredExtensions`, and `authTokenEnvVar` (Bearer token or custom `authHeaderName`). |
| Codex (`"codex"`) | Drives a local or WSL `codex app-server --stdio` session with persistent thread resume (`thread/start`, `thread/resume`, `thread/read`), `clientUserMessageId` crash recovery, optional isolated Git `worktreeName`, and `turn/interrupt`. | `codex` CLI installed and authenticated (`codex login` or `OPENAI_API_KEY`). |
| ACP (`"acp"`) | Drives any Agent Client Protocol stdio agent (`antigravity`, `claude`, `gemini`, `cursor`, `copilot`, `goose`, `deepseek-harness`, `devin`, `opencode`, `pi`, `droid`, `kimi`, `openclaw`, or custom `command`) with `session/new`, `session/load`, permission policy gating (cancelling Antigravity `interaction_` user questions even under `approve-all`), optional isolated Git `worktreeName`, optional Linux Bubblewrap OS write confinement (`receiverWriteRoots` via `bridge_handoff_start_scoped`), and `session/cancel`. | Target ACP agent CLI or `npx` adapter on `PATH` (plus Linux `/usr/bin/bwrap` for `receiverWriteRoots`). |
| acpx (`"acpx"`) | Dynamically loads optional `acpx/runtime` (`>=0.23.0`) at runtime (zero hard dependency bloat) to delegate into `acpx`'s persistent queue-owner sessions, with ordered per-session `modeId` / `model` controls, isolated Git `worktreeName` support, and cross-restart turn recovery via `watchSession` shared journals. | Optional `acpx` installed in runtime/workspace (`npm install acpx`) or `acpxRuntimePath` configured. |
| Claude CLI (`"claude-cli"`) | Launches and owns fresh native local Claude Code CLI sessions (`--print --output-format stream-json --session-id / --resume`) in a detached worker with verified `system/init` `bypassPermissions` (default) or `acceptEdits` pinning, strict `--tools` allowlist, unlimited `bridge_handoff_continue` loops, isolated `worktreeName` support, and `observed.claudeCli.desktopResumeCommand`. See [docs/claude-cli-transport.md](docs/claude-cli-transport.md). | Absolute path to locally installed authenticated `claude` CLI binary and project `cwd`. |
| Desktop (`"desktop"`) | Delegates tasks and local file references into an allowlisted existing **Claude Desktop Code** session (`profile: "general"` for domain-agnostic code/research/coordination or `profile: "design"` with optional **Claude Design Canvas** container) via `bridge_sessions_list`, `bridge_session_read`, and `bridge_handoff_start_existing` with transcript-verified read/output evidence, pending tool-approval diagnosis, and zero UI/keyboard/mouse automation. See [docs/claude-design-handoff.md](docs/claude-design-handoff.md) and [docs/claude-receiver-hook.md](docs/claude-receiver-hook.md). | Allowlisted Claude Desktop Code session IDs, local session/transcript directories, and Claude executable path. |
| Antigravity Desktop (`"antigravity-desktop"`) | Delegates multi-turn tasks in the background into an allowlisted existing **Antigravity Desktop App** conversation via the bundled `clawhandoff-antigravity/bridge` companion plugin sidecar (`agentapi send-message`), with independent `.system_generated/messages/` (`read.json` vs `undelivered/`), executor error (`conversations/<id>.db`), and `transcript_full.jsonl` multi-step verification and optional passive foreground evidence. See [docs/antigravity-desktop-handoff.md](docs/antigravity-desktop-handoff.md). | Companion plugin installed once (`clawhandoff antigravity-plugin install`) and explicit `allowedConversationIds` UUIDs. |

### Use an existing Robo chat in Chrome

1. Open the intended conversation in exactly one tab. Copy its full HTTPS URL and leave the message box empty.
2. In that Chrome instance, open `chrome://inspect/#remote-debugging` and enable remote debugging. Allow the connection in Chrome when prompted. Browser mode uses the signed-in session and requires no Team device pairing. [Chrome connection instructions](https://developer.chrome.com/blog/chrome-devtools-mcp-debug-your-browser-session)
3. Save the following as `bridge-config.json`. Replace the example URL and executable with yours. `targetId` is the bridge’s local name for this connection. `agentId` identifies the agent in the URL.

```json
{
  "targets": {
    "robo-web": {
      "targetId": "robo-web",
      "transport": "browser",
      "agentId": "roboclaw",
      "sessionUrl": "https://team.example/chat/roboclaw/YOUR-EXISTING-CHAT-ID",
      "browserMcp": {
        "command": "/absolute/path/to/chrome-devtools-mcp",
        "args": ["--no-usage-statistics", "--no-performance-crux"]
      }
    }
  }
}
```

Use Chrome DevTools MCP on the same OS as Chrome. If the bridge runs in WSL and Chrome runs on Windows, set `browserMcp.command` to the WSL path to Windows `node.exe`. Set the first entry in `browserMcp.args` to the Windows path to the installed `chrome-devtools-mcp.js`, followed by the options above. The bridge adds the auto-connect and structured-output flags. Robo uses the tools and GitHub identity available in that Team session.

If more than one part of the URL could be the start of the session route, set the target’s `basePath` to the Control UI mount. For `https://team.example/dashboard/chat/roboclaw/topic` served under `/dashboard`, use `"basePath": "/dashboard"`. Use `"/"` for a root deployment. Unambiguous URLs work without this field.

### Connect to a Gateway

For Gateway access, save this as your config or merge the target into the same `targets` object. The bridge stores its client profile under its data directory by default.

```json
{
  "targets": {
    "robo": {
      "targetId": "robo",
      "transport": "gateway",
      "url": "https://gateway.example",
      "authMode": "edge-cloudflare",
      "cloudflaredPath": "/absolute/path/to/cloudflared",
      "agentId": "main",
      "projectId": "example-project"
    }
  }
}
```

- **Cloudflare Access.** Supply your Gateway URL, agent and project. If preflight reports `AUTH_LOGIN_REQUIRED` or returns login instructions, run `cloudflared access login` with the URL in the remediation and check again.
- **Direct token.** Use `"authMode": "direct-token"` with the appropriate `ws://` or `wss://` Gateway URL. Set `tokenEnvVar` to the **name** of the environment variable containing the token. The bridge process must inherit it. The default name is `OPENCLAW_BRIDGE_TARGET_TOKEN`.
- **Existing profile.** Use `"authMode": "existing-profile"` and a `profileDir` containing an `openclaw.json` for the configured Gateway. The bridge checks that the stored remote URL matches.

For one Gateway, you can omit the config file and set `OPENCLAW_HANDOFF_URL`, `OPENCLAW_HANDOFF_AGENT` and, when applicable, `OPENCLAW_HANDOFF_PROJECT` in the MCP server’s environment. `OPENCLAW_HANDOFF_TARGET_ID` defaults to `robo` and `OPENCLAW_HANDOFF_AUTH_MODE` defaults to `edge-cloudflare`. `OPENCLAW_HANDOFF_CLI` and `OPENCLAW_HANDOFF_CLOUDFLARED` override the executable paths. An explicit `--config` or `CLAWHANDOFF_CONFIG_PATH` selects file-based targets instead.

### Connect to A2A, Codex, ACP, or acpx agents

You can mix remote A2A agents, local Codex threads, built-in ACP stdio agents, and optional `acpx` shared-runtime targets in the same `targets` map:

```json
{
  "targets": {
    "remote-a2a": {
      "targetId": "remote-a2a",
      "transport": "a2a",
      "url": "https://agent.example.com",
      "authTokenEnvVar": "REMOTE_A2A_TOKEN"
    },
    "codex-local": {
      "targetId": "codex-local",
      "transport": "codex",
      "cwd": "/absolute/path/to/repo",
      "approvalPolicy": "never",
      "sandbox": "workspace-write"
    },
    "claude-local": {
      "targetId": "claude-local",
      "transport": "acp",
      "agent": "claude",
      "cwd": "/absolute/path/to/repo",
      "permissionMode": "approve-all"
    },
    "codex-acpx": {
      "targetId": "codex-acpx",
      "transport": "acpx",
      "agent": "codex",
      "cwd": "/absolute/path/to/repo",
      "permissionMode": "approve-all"
    }
  }
}
```

- **A2A (`"transport": "a2a"`).** Discovers the Agent Card automatically (`/.well-known/agent-card.json` with `/.well-known/agent.json` fallback, or custom `agentCardPath`) and speaks A2A v1.0 (`SendStreamingMessage` / `SubscribeToTask` / `SendMessage` / `GetTask` / `ListTasks` / `CancelTask`) or v0.3 (`message/stream` / `tasks/resubscribe` / `message/send` / `tasks/get` / `tasks/cancel`). Set `streaming` to `"auto"` (default: SSE when Agent Card advertises `capabilities.streaming=true`, else polling), `"sse"`, or `"poll"`. Negotiates extensions via `A2A-Extensions` (v1.0) / `X-A2A-Extensions` (v0.3) (`requestedExtensions` / `requiredExtensions`, fail-closed on unactivated required extensions and supporting `urn:clawhandoff:verified-handoff:v1`). Enforces strict byte, SSE frame, and retained-artifact bounds, and restricts discovered RPC/SSE endpoints to the configured target origin without HTTPS downgrade or automatic HTTP redirects.
- **Codex (`"transport": "codex"`).** Launches `codex app-server --stdio` (override with `command` / `args` if needed, for example `["wsl", "codex", "app-server", "--stdio"]`). Passing `worktreeName` to `bridge_handoff_start` creates a detached Git worktree under `<dataDir>/worktrees/` at the pinned commit so your primary working tree stays untouched.
- **ACP (`"transport": "acp"`).** Built-in `agent` presets include `antigravity`, `claude`, `gemini`, `cursor`, `copilot`, `codex`, `goose`, `deepseek-harness`, `devin`, `octomind`, `opencode`, `pi`, `droid`, `kimi`, `kiro`, `qwen`, and `openclaw`, or pass an explicit `command` and `args`. Supports `permissionMode` (`"approve-all"`, `"approve-reads"`, or `"deny-all"`), isolated `worktreeName` creation, and optional Linux Bubblewrap OS write confinement (`receiverWriteRoots` via `bridge_handoff_start_scoped` — see [docs/receiver-write-scope.md](docs/receiver-write-scope.md)).
- **acpx (`"transport": "acpx"`).** Dynamically imports `acpx/runtime` (`>=0.23.0`) on demand (either from your runtime/workspace `node_modules` or an explicit `acpxRuntimePath` / `CLAWHANDOFF_ACPX_RUNTIME_PATH`) without adding `acpx` to `clawhandoff`'s package dependencies. Uses `acpx`'s persistent queue-owner sessions so in-flight turns survive `clawhandoff` restarts and recover passively through `watchSession` without re-dispatching prompts. Applies configured `modeId` and `model` once per session before prompt dispatch, and supports `sessionName`, custom `command`/`args` registry overrides, `permissionMode`, and isolated `worktreeName` creation.
- **Claude CLI (`"transport": "claude-cli"`).** Launches fresh native Claude Code CLI sessions (`--print --output-format stream-json --session-id / --resume`) via a detached worker backed by `bridge-state.sqlite`. Defaults to `permissionMode: "bypassPermissions"` (with one-way session pinning and per-turn `system/init` verification) and strict file-tool allowlists (`--tools Read,Glob,Grep,Edit,Write`). Returns `observed.claudeCli.desktopResumeCommand` (`claude --desktop --resume <uuid>`) when you later want to open the session in Claude Desktop; headless CLI sessions do not carry Desktop's host-bound Design Canvas tools (use `transport: "desktop"` for `Yapılar -> Tasarım`). See [docs/claude-cli-transport.md](docs/claude-cli-transport.md).
- **Structured Delivery Diagnosis (`observed.deliveryDiagnosis`).** Across `desktop`, `claude-cli`, `a2a`, `acp`, and `acpx`, failures, refusals, pending Desktop tool approvals (`category: "permission"`), busy/in-flight waits, and uncertain turns populate `observed.deliveryDiagnosis` (`phase`, `sent`, `category`, `retrySafe`, `summary`, `remediation`) so callers can distinguish pre-send refusals (`sent: "no"`) from uncertain in-flight states (`sent: "unknown"`, `retrySafe: false`) without scraping error strings.

## Register the bridge with your local assistant

Register a **stdio MCP server** named `clawhandoff` using the Node path from the build step. For clients that accept an `mcpServers` JSON object, the entry looks like this. Replace all three paths with absolute paths on the machine running the client.

```json
{
  "mcpServers": {
    "clawhandoff": {
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/clawhandoff/dist/cli.js", "--config", "/absolute/path/to/bridge-config.json"]
    }
  }
}
```

Claude Code and Codex can register the same server from the command line. Run the command for your client.

```sh
# Claude Code
claude mcp add clawhandoff -- /absolute/path/to/node /absolute/path/to/clawhandoff/dist/cli.js --config /absolute/path/to/bridge-config.json

# Codex
codex mcp add clawhandoff -- /absolute/path/to/node /absolute/path/to/clawhandoff/dist/cli.js --config /absolute/path/to/bridge-config.json
```

Ask your assistant to read the [orchestrator skill](skills/autonomous-handoff/SKILL.md) before the first handoff. Hosts that expose MCP prompts can also select `autonomous-handoff` with `targetId` and `goal`. Registration alone makes the tools available.

## Run a first handoff

These are arguments for MCP tools in your local assistant. Use `robo` in place of `robo-web` if you configured the Gateway example.

**1. Check the target.** Call `bridge_preflight` with `{"targetId":"robo-web"}`. For Chrome, expect `browserReady: true`. Its `gatewayHealthy: false` field is expected because no Gateway RPC ran. For a Gateway target, look for `gatewayHealthy: true`, `authReady: true` and `agentFound: true`. Preflight sends no task message.

**2. Start a read-only code investigation.** Call `bridge_handoff_start` with the following object. It uses a published commit of this project and requests no edits, pushes or publication. For other work, run `git rev-parse HEAD` in the repository you want reviewed and use the full SHA. Use a fresh `requestId` for each new task and reuse that ID if the same start call needs a retry.

```json
{
  "targetId": "robo-web",
  "waitBudgetMs": 5000,
  "envelope": {
    "schemaVersion": "0.2",
    "requestId": "browser-receipt-review-01",
    "workspaceId": "clawhandoff",
    "title": "Review browser reply ownership",
    "outcome": "Explain how the bridge handles a past success report quoted in a new Robo reply.",
    "mode": "investigate",
    "publisherOwner": "none",
    "gitContext": {
      "repoId": "MertBasar0/clawhandoff",
      "pinnedBaseCommitSha": "c210b9022aadbf9a6518ed8582095bab29402526"
    },
    "requestedCapabilities": {
      "allowCodeEdit": false,
      "allowBranchPush": false,
      "allowManagedPublishStage": false
    },
    "acceptanceCriteria": ["Identify the code that binds the result to the current turn, or say what evidence is missing."]
  }
}
```

**3. Save the returned `handoffId` and follow `orchestratorDirective.action`.** `waitBudgetMs` controls how long to observe a turn during a call. If the work is still running, the bridge returns `POLL_ATTACH`. Call `bridge_handoff_attach` with that `handoffId`, including after restarting the bridge. Use the same data directory across restarts (default `~/.clawhandoff`, configurable via `dataDir` or `CLAWHANDOFF_DATA_DIR`).

| Action | What the local assistant does |
| --- | --- |
| `POLL_ATTACH` | Observe the existing turn with `bridge_handoff_attach`. |
| `CONTINUE_AUTONOMOUSLY` | Read `reported.blockers`, inspect the pinned source or run the authorized local check, then call `bridge_handoff_continue` with the evidence. |
| `COMPLETE` | Check the acceptance criteria against the evidence and report the outcome. Read the remote agent’s claims in `reported` and the bridge’s Git and PR observations in `observed`. |
| `ESCALATE_TO_HUMAN` | Explain the specific permission issue, unresolved submission or repeated blocker. |
| `PUBLISH_LOCALLY` / `AUTHORIZE_REMOTE_PUBLISH` | Follow the selected [publication contract](#git-verification-and-publication) within the authority already granted. |

For example, if Robo asks whether the regression test passes, the local assistant can run it at the pinned revision and send its receipt with `bridge_handoff_continue`. Replace the placeholders below with the returned ID and the actual test receipt.

```json
{
  "handoffId": "REPLACE_WITH_RETURNED_HANDOFF_ID",
  "intent": "counter_evidence_or_followup",
  "message": "REPLACE_WITH_THE_TEST_NAME_AND_ACTUAL_RESULT",
  "evidenceRefs": [
    {"claim": "REPLACE_WITH_WHAT_THE_RESULT_SHOWS", "sourceRef": "REPLACE_WITH_COMMIT_BOUND_TEST_RECEIPT"}
  ]
}
```

Use a stable `sourceRef` for each distinct artifact. The assistant verifies its contents and summarizes the relevant result for Robo. Reusing the same reference does not count as new evidence. The first instruction is turn 1. Each follow-up uses the next turn number in the same handoff, with no turn limit. The loop pauses when the local assistant stops calling tools. Existing numeric turn limits in older requests, configurations, and saved handoffs are ignored. The compatibility field `remainingTurnBudget` returns `null`.

## Recover an interrupted handoff

Keep exactly one tab open at the configured chat URL with its input empty. If a Chrome connection request times out, call `bridge_handoff_attach` with the saved `handoffId` (or the ID in the error message). Keep Chrome visible and accept the new connection prompt while the call is waiting. A virtualized chat may require scrolling back to the relevant turn. The bridge correlates a submitted `Bridge-Turn` with a reply marked `Bridge-Reply`. The reply’s final `handoff-result` block must open and close at the start of a line.

**Failed and stalled replies.** When the chat shows that a reply could not be completed, the bridge sends a short follow-up that starts with `Bridge-Nudge: <idempotencyKey>` and asks Robo to continue and finish with the same `Bridge-Reply` marker. It does the same when the chat stays idle with no answer for `recovery.idleStallMs` (default 3 minutes). It sends at most `recovery.maxNudges` (default 2) per turn and counts them from the chat itself. After that the turn becomes `uncertain` with the reason. A chat that still shows Robo as working with nothing changing for `recovery.busyStallMs` (default 20 minutes) also becomes `uncertain`: a sub-session may be stuck, and the bridge cannot see sub-sessions. Pressing **Try again** in the chat yourself does not break the turn. A later attach still accepts the turn's reply. Set `recovery` on the browser target to change these limits.

**Loading, disconnected and offline chats.** The bridge reads nothing from a chat that is still loading or that shows "Connecting… · Saved conversation", and it never types into one. It waits for the chat to recover by itself, then reloads the tab a bounded number of times, or opens it again if it was closed. A request that was typed but not sent because the chat was loading is sent exactly once, when the chat is ready, unless the transcript already shows it. A stale bridge draft in the composer is cleared before a new message is typed. For a turn that updates an existing pull request, the bridge also checks the pull request head on GitHub: a push that already landed is reported as progress, and any nudge tells Robo not to push again. When Chrome cannot load pages, or the chat does not recover, the directive is `RESTORE_BROWSER` with a concrete step in its reason. `orchestratorDirective.condition` names the state. See [docs/browser-recovery.md](docs/browser-recovery.md) for the states, directives and limits (each overridable with a `CLAWHANDOFF_BROWSER_*` environment variable).

A browser error names its cause in parentheses, such as `(browser_connect_timeout)` when Chrome did not finish attaching within Chrome DevTools MCP’s 60-second limit, `(browser_connect_failed)` when remote debugging is off, or `(mcp_transport_closed)` when the Chrome DevTools MCP process exited. An uncertain turn records the same text. Raw tool output stays private because it can describe other tabs. If the browser reconnects during a call, the bridge finds the chat tab again and repeats the interrupted step once, starting with its checks. It repeats a fill or click only when Chrome DevTools MCP shows that the first attempt never reached the page. If the chat is then not open in exactly one tab, the bridge stops with `(browser_reconnected)`.

SQLite records the intent before sending. Use `bridge_handoffs_list` (with optional `targetId`, `lifecycleStatus`, and `limit` filters) to inspect active, pending-verification, or historical handoffs in the local store without polling targets, and `bridge_handoff_inspect` to read a specific stored turn. An attach may deliver a prepared, unsent intent. If a send was attempted and its acceptance is unknown, attach looks for the existing receipt. If `lifecycleStatus` is `uncertain`, inspect the original conversation before retrying to avoid sending the task twice.

**Updating an existing pull request.** Set `gitContext.updatePullRequest` to the pull request URL and its current head (`expectedHeadSha`), together with `expectedTreeSha`. The open pull request then no longer counts as an earlier publication. While its head is still `expectedHeadSha`, publication can be authorized, even again after an attempt that never landed. A head that moved to a commit with `expectedTreeSha` counts as published, whatever commit the publisher made. Any other head stops the gate as uncertain.

**An uncertain turn that cannot resolve.** An ACP prompt that ends without any reply (an agent whose models all failed authentication ends this way) or refuses now settles as `failed`, and the handoff can continue. A turn that stays `uncertain` (for example, a run lost when the bridge process restarted) blocks `bridge_handoff_continue`. After checking the target, call `bridge_handoff_reconcile` with the handoff and a reason. It attaches first; if the turn is still uncertain, it closes it as `failed` so the same handoff and remote session can continue. It refuses a turn that authorized publication, a handoff with a publication record, and an update of an existing pull request whose head moved. Unlike abort, the handoff stays open.

Use `bridge_handoff_abort` for an intentional cancellation. It can cancel a recorded Gateway run or close a browser turn before submission. For a submitted browser turn, stop Robo in the chat UI if necessary. After reviewing the conversation, `localOnly: true` closes local browser tracking while the remote conversation continues.

## Git verification and publication

For a task that needs Git verification, configure a repository to fetch from with `gitContext.remoteUrlOrPath` or `gitContext.localRepoPath`. `bridge_verify_git` accepts a `handoffId` and a reachable `candidateRef`. It fetches into an isolated bare mirror without checking out candidate code, running hooks or fetching submodules. It checks the candidate’s ancestry and optional expected tree. `lockedPaths` are protected from changes after `pinnedSourceCommitSha` (or `pinnedBaseCommitSha` if no source commit was supplied), including changes reverted before the tip.

A `candidateRef` is a plain ref, or a ref qualified with its GitHub repository, as in `owner/repo:refs/heads/branch`. If `owner/repo` is the handoff’s `repoId`, the bridge fetches the ref from the configured repository. Otherwise it fetches it from `https://github.com/<owner>/<repo>.git`. It refuses anything else, such as a refspec.

When the target also reports a pull request of the handoff’s `repoId` (or one is already recorded) and GitHub confirms that its head branch is the candidate branch, the pull request head wins. The configured repository is used only when it serves exactly that head commit. Otherwise the bridge fetches `refs/pull/<n>/head` from the pull request’s repository, so a fork that never received a managed publisher’s branch, or holds an older copy of it, no longer hides the published head. The tree, ancestry and locked-path checks are the same. `bridge_verify_git` with an explicit `remoteUrlOrPath` keeps that remote.

The initial `publisherOwner` determines who can be asked to publish. When omitted from the envelope, the bridge defaults to `remote_gated` (configurable via `defaultPublisherOwner` in `bridge-config.json` or `CLAWHANDOFF_DEFAULT_PUBLISHER_OWNER`).

| `publisherOwner` | Who acts |
| --- | --- |
| `remote_gated` (default) | The remote agent prepares the candidate with `allowManagedPublishStage: false` (including any contributor `Co-authored-by:` commit trailer in Stage 1). On `AUTHORIZE_REMOTE_PUBLISH`, call `bridge_handoff_continue` with `intent: "authorize_publish"`, the handoff ID and an authorization message. The bridge rechecks the verified commit before sending the authorization. The remote agent cooperates with this protocol using its existing permissions. |
| `none` | Use for a report or verification without publication. |
| `local` | Opt-in local publication: the local assistant publishes the verified candidate when authorized. To enforce a local-only boundary, use a remote worker without publishing credentials or tools. |

PR reconciliation requires an authenticated GitHub CLI (`gh`) with read access to the repository. The bridge checks an open PR’s exact head. Without a PR URL it requires a unique same-repository match, so a PR from a fork needs its URL. Verify the destination branch separately when it matters. If a publish might have succeeded, an empty search is insufficient to repeat it safely. Preflight can optionally search for rival PRs when given both `repoId` and `issueQuery`. An empty advisory list can also mean `gh` was unavailable.

To retry an existing-PR update, inspect the last publish turn's target tool result first. If OpenClaw rejected its request parameters before accepting publication, submit the correction in an evidence follow-up. When the same candidate is ready again, authorize it with `retryOfPublishTurnNumber` set to the rejected turn's `turnNumber`. The bridge checks that the settled turn recorded that validation error for the same ref, commit and tree and that GitHub still shows the expected pre-publish head.

## Approve an exact artifact (opt-in)

When a result must be checked byte for byte before it is used, such as a release note or a configuration file, use the artifact pipeline on a `claude-cli` target. Coding and pull request handoffs are unaffected.

1. **Producer** (`mode: "produce_artifact"`): a session with read-only tools returns the artifact. The bridge records its SHA-256.
2. **Toolless reviewer** (`mode: "review_artifact"`): a separate session, attested to have no tools, judges the same bytes against the same acceptance criteria. `REVISE` vetoes that digest permanently. The producer then returns a new artifact, for at most 3 review rounds by convention.
3. **Approval gate** (`bridge_artifact_commit`): approves one digest. It either creates a new file under a directory from the `deliveryRoots` setting, never overwriting, or returns the approved bytes for a stated purpose (`sealed_only`).

This brings the bridge to 15 MCP tools. See [docs/claude-cli-transport.md](docs/claude-cli-transport.md#artifact-approval-opt-in) for the contract, delivery rules and crash recovery.

## Test the loop locally

`pnpm test` exercises the bridge against temporary Git repositories and simulated browser, Gateway and GitHub responses.

For a test with a real local assistant and a simulated remote reviewer, run `node test/helpers/host-acceptance.mjs setup` from the built checkout. Open the printed workspace in your assistant, register the printed MCP configuration, give it the printed goal and let it run the smoke test. Then run the printed verification command. Success includes `"accepted": true`, one remote session and the recorded actions `CONTINUE_AUTONOMOUSLY` followed by `COMPLETE`. The test runs entirely against the fixture and requires no Team account.
