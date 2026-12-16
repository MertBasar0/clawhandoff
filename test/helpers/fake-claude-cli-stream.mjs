import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

const argv = process.argv.slice(2);
if (argv.includes("--version")) {
  process.stdout.write("2.1.345 (Fake Claude Code Stream)\n");
  process.exit(0);
}

function getFlag(name) {
  const idx = argv.indexOf(name);
  return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : undefined;
}

const sessionId = getFlag("--session-id") ?? getFlag("--resume") ?? "missing-session-id";
const isResume = argv.includes("--resume");
const permissionMode = getFlag("--permission-mode") ?? "default";
const tools = getFlag("--tools") ?? "";
const restricted = argv.includes("--restricted");
const model = getFlag("--model");
const effort = getFlag("--effort");

const chunks = [];
for await (const chunk of process.stdin) {
  chunks.push(Buffer.from(chunk));
}
const promptText = Buffer.concat(chunks).toString("utf8");

const stateFile = process.env.FAKE_CLAUDE_CLI_STREAM_STATE;
let turnConfig = {};
if (stateFile && existsSync(stateFile)) {
  const state = JSON.parse(readFileSync(stateFile, "utf8"));
  state.invocations = state.invocations ?? [];
  const turnIdx = state.invocations.length;
  state.invocations.push({
    sessionId,
    isResume,
    permissionMode,
    restricted,
    tools,
    model,
    effort,
    cwd: process.cwd(),
    promptText,
    argv,
  });
  turnConfig = (state.turns && state.turns[turnIdx]) || {};
  writeFileSync(stateFile, JSON.stringify(state, null, 2));
}

const reportedSessionId = turnConfig.mismatchSession ?? sessionId;
const reportedMode = turnConfig.mismatchMode ?? permissionMode;

process.stdout.write(
  JSON.stringify({
    type: "system",
    subtype: "init",
    session_id: reportedSessionId,
    permissionMode: reportedMode,
    tools: tools.split(",").filter(Boolean),
  }) + "\n",
);

if (turnConfig.delayMs) {
  await delay(turnConfig.delayMs);
}

if (turnConfig.exitCode && turnConfig.exitCode !== 0) {
  process.stderr.write(turnConfig.stderr ?? "Fake Claude CLI crashed\n");
  process.exit(turnConfig.exitCode);
}

const resultEvent = {
  type: "result",
  subtype: turnConfig.isError ? "error_during_execution" : "success",
  is_error: Boolean(turnConfig.isError),
  session_id: reportedSessionId,
  result:
    turnConfig.replyText !== undefined
      ? turnConfig.replyText
      : `Turn completed.\n\`\`\`handoff-result\n${JSON.stringify({
          disposition: "completed",
          summaryDelta: `Fake reply (${reportedMode})`,
          blockers: [],
          claimedChecks: [],
        })}\n\`\`\``,
  ...(turnConfig.permissionDenials ? { permission_denials: turnConfig.permissionDenials } : {}),
  ...(turnConfig.errors ? { errors: turnConfig.errors } : {}),
};

process.stdout.write(JSON.stringify(resultEvent) + "\n");
process.exit(0);
