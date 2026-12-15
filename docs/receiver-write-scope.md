# Receiver Write Scope (`receiverWriteRoots`)

Use the MCP tool `bridge_handoff_start_scoped` when a task may write **only** to specific persistent host directories. Require that exact tool at discovery and stop if it is missing — older servers may discard unknown capability fields sent to `bridge_handoff_start`.

## Configuring a local offline worker (`transport: "acp"`)

The operator supplies dedicated local Linux directories and an ACP command that runs inside an offline Linux Bubblewrap sandbox.

```json
{
  "dataDir": "/srv/controller/state",
  "targets": {
    "worker": {
      "targetId": "worker",
      "transport": "acp",
      "command": "/usr/bin/python3",
      "args": ["/srv/jobs/task-17/work/worker.py"],
      "cwd": "/srv/jobs/task-17/work",
      "receiverWriteRoots": [
        "/srv/jobs/task-17/work",
        "/srv/jobs/task-17/results"
      ]
    }
  }
}
```

### Contract rules

- Set the handoff envelope's `mode` to `"implement"` and `publisherOwner` to `"none"`.
- Set `requestedCapabilities` with the exact same `receiverWriteRoots` set (order-insensitive), `allowCodeEdit: true`, `allowBranchPush: false`, and `allowManagedPublishStage: false`.
- Do not pass `worktreeName` on a write-scoped handoff.
- The bridge persists the contract with the task and binds the receiving target configuration, granted directories, and their `dev:ino` directory-and-ancestor identities to the route (`acp:scoped:<configHash>:<rootsPin>#<handoffId>`).
- Reordering the `receiverWriteRoots` list is allowed; a duplicate `requestId` or a `bridge_handoff_continue` call can never widen or swap the admitted roots or `updatedLocalRepoPath`.
- Generic `bridge_preflight` on a scoped target validates the roots and never starts the worker.
- Ordinary unscoped handoffs remain available on targets configured without `receiverWriteRoots`. Scoped targets reject unscoped `bridge_handoff_start` calls fail-closed.

## OS enforcement requirements & boundaries

- Requires a Linux host with unprivileged user namespaces and `/usr/bin/bwrap` (Bubblewrap) supporting `--bind-fd` and `--disable-userns`.
- Non-Linux hosts (including Windows) and non-`acp` transports (including `a2a`, `acpx` shared daemons, `codex`, `gateway`, `browser`, and `desktop`) fail closed on `bridge_handoff_start_scoped`.
- Inside the sandbox, the worker and its child processes see a read-only system runtime (`/usr`, `/proc`, `/dev`, private `/tmp`) and only the pinned writable directories bound by file descriptor (`--bind-fd`). Their process tree, temporary storage, and network namespace are isolated (`--unshare-all --unshare-user --disable-userns --cap-drop ALL --clearenv`), and bridge environment variables/credentials are omitted.
- The bridge keeps its own `dataDir`, config file, and installation root strictly outside any granted `receiverWriteRoots`.
- Missing, aliased (symlink/hardlink/FIFO), nested, overlapping, changed, or unsupported-filesystem roots (including Windows drives exposed through `/mnt/*` in WSL) block execution without ever retrying unconfined.
- After a task has settled, its existing receipt can still be inspected locally via `bridge_handoff_inspect`.

## Existing provider conversations

An existing provider GUI session needs a receiver-side control that the host actually invokes. The packaged Claude `PreToolUse` command hook (`dist/claude-receiver-hook.js`) gates native `Read`, `Edit`, and `Write` tool calls and denies shell, delegation, and unknown tools (see [Claude Receiver Hook](claude-receiver-hook.md)). Because the bridge cannot remotely attest that an existing Claude Desktop or IDE session has that managed hook active, GUI sessions remain ineligible for `bridge_handoff_start_scoped`.
