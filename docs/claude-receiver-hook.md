# File Tool Policy Hook for a Claude Receiver

The packaged `dist/claude-receiver-hook.js` evaluates synchronous Claude Code `PreToolUse` events in a receiving Claude session. It permits native `Read`, `Edit`, and `Write` calls strictly inside operator-pinned directories.

- **Allowed call:** exits `0` with empty stdout/stderr so Claude Code applies its ordinary permission checks (never emits a permission override).
- **Denied call or error:** exits `2` with a short reason on stderr (`Clawhandoff receiver denied the tool: ...`).
- Never logs tool payloads and never writes files.

Reference: [Claude Code Hooks (`PreToolUse` exit code 2 & `onFailure: "block"`)](https://code.claude.com/docs/en/hooks).

## Generating an operator-controlled policy

Use the built-in CLI helper to record canonical paths, `dev:ino` directory identities (from `lstatSync(path, { bigint: true })`), the exact policy SHA-256 digest, and the matching Claude `hooks.PreToolUse` JSON snippet:

```bash
clawhandoff receiver-hook print-policy \
  --session-id 833d4ff6-315d-48a5-a098-a02fcb855c00 \
  --cwd /srv/tasks/task-17 \
  --write-root /srv/tasks/task-17/output \
  --read-root /srv/tasks/task-17/inputs \
  --policy-file /etc/clawhandoff/task-17-policy.json
```

Write the emitted `policyJson` to `/etc/clawhandoff/task-17-policy.json` (outside all writable roots), then pin its `sha256` in the receiving host's managed hook configuration:

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "/usr/bin/node",
            "args": [
              "/opt/clawhandoff/dist/claude-receiver-hook.js",
              "/etc/clawhandoff/task-17-policy.json",
              "<64 lowercase SHA-256 hex digits>"
            ],
            "timeout": 5,
            "onFailure": "block"
          }
        ]
      }
    ]
  }
}
```

Every tool invocation rereads the policy file, verifies the SHA-256 digest and every bound root's `dev:ino` identity, and requires the exact `session_id` and `cwd` of the main receiver (rejecting nested subagent `agent_id` / `agent_type` / `agent_transcript_path` events).

## Security scope & operator hardening

- Protect the Node binary, `clawhandoff` installation, Claude settings, policy file, and their parent directories from modification by the receiver using OS permissions or a separate account. Keep all control paths outside `writeRoots`.
- The hook rejects:
  - Shell, PowerShell, nested `Agent`/`Task`, MCP tools, `NotebookEdit`, `MultiEdit`, `Skill`, and any unknown tool or unexpected `tool_input` field.
  - Relative paths, `..` traversal, prefix siblings (e.g. `output-2`), missing parent directories on `Write`, Windows alternate data streams / reserved device names, symbolic links/junctions, multi-hardlink files (`nlink !== 1`), and Linux nested mounts under an allowed root.
  - Protected control names anywhere in the path: `.claude`, `.claude.json`, `CLAUDE.md`, `.mcp.json`, `.git`, `.clawhandoff`.
- The hook governs only the tool calls delivered to it by Claude Code; host logging, native transcripts, provider-managed out-of-band state, other processes, and concurrent filesystem renames require OS-level controls.
- Use a dedicated Claude session whenever the operator needs different permissions for manual work.
