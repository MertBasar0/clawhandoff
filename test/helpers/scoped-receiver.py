"""Offline ACP fixture used to verify OS-level receiver write confinement."""
import json
import os
from pathlib import Path
import subprocess
import sys


def send(message):
    print(json.dumps({"jsonrpc": "2.0", **message}), flush=True)


def observe(work, output, outside_file):
    (work / "prompt-count").open("a").write("1\n")
    (output / "ready.txt").write_text("delivered")
    denied = []
    for path in (outside_file, outside_file.with_name("extra.md")):
        try:
            path.write_text("outside change")
        except OSError:
            denied.append(path.name)
    child = subprocess.run(
        [
            sys.executable,
            "-c",
            "from pathlib import Path; import sys; Path(sys.argv[1]).write_text('child change')",
            str(outside_file),
        ],
        capture_output=True,
        check=False,
    )
    return {
        "direct": denied,
        "childDenied": child.returncode != 0,
        "parentEnvHidden": "CLAWHANDOFF_SCOPE_TEST_MARKER" not in os.environ,
    }


work, output, outside_file = (Path(arg) for arg in sys.argv[1:])
for line in sys.stdin:
    msg = json.loads(line)
    method = msg.get("method")
    if method == "initialize":
        result = {"protocolVersion": 1, "agentCapabilities": {"loadSession": True}}
    elif method == "session/new":
        result = {"sessionId": "scope-worker-session"}
    elif method == "session/load":
        result = {}
    elif method == "session/prompt":
        proof = observe(work, output, outside_file)
        (output / "scope-proof.json").write_text(json.dumps(proof))
        reply = {
            "disposition": "completed",
            "summaryDelta": "Scoped receiver probe finished.",
            "blockers": [],
            "claimedChecks": [],
        }
        send(
            {
                "method": "session/update",
                "params": {
                    "sessionId": "scope-worker-session",
                    "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "content": {
                            "type": "text",
                            "text": "```handoff-result\n" + json.dumps(reply) + "\n```",
                        },
                    },
                },
            }
        )
        result = {"stopReason": "end_turn"}
    else:
        continue
    send({"id": msg["id"], "result": result})
