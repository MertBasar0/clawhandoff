import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { BridgeService } from "../src/bridge-service.js";
import { loadBridgeConfig } from "../src/config.js";
import { BridgeStore } from "../src/store.js";
import { ClaudeCliTransportAdapter, createDefaultTransportAdapters } from "../src/transports/index.js";
import type { BridgeConfig } from "../src/types.js";
import { createTempGitFixture } from "./helpers/git-fixture.js";

const FAKE_CLAUDE_CLI = resolve(process.cwd(), "test/helpers/fake-claude-cli-stream.mjs");

function setupClaudeCliTest(
  turns: Array<Record<string, unknown>>,
  targetOverrides: Record<string, unknown> = {},
) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "clawhandoff-claude-cli-")));
  const workDir = join(root, "project");
  const dataDir = join(root, "state");
  mkdirSync(workDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  const stateFile = join(root, "fake-claude-state.json");
  const configPath = join(root, "bridge-config.json");
  writeFileSync(stateFile, JSON.stringify({ turns, invocations: [] }, null, 2));

  const targetConfig = {
    transport: "claude-cli",
    targetId: "claude-local",
    executable: process.execPath,
    executableArgs: [FAKE_CLAUDE_CLI],
    cwd: workDir,
    ...targetOverrides,
  };
  writeFileSync(
    configPath,
    JSON.stringify({ dataDir, targets: { "claude-local": targetConfig } }, null, 2),
  );

  const prevEnv = process.env.FAKE_CLAUDE_CLI_STREAM_STATE;
  process.env.FAKE_CLAUDE_CLI_STREAM_STATE = stateFile;

  let reqCounter = 0;
  const makeEnvelope = (overrides: Record<string, unknown> = {}) => ({
    schemaVersion: "0.2" as const,
    requestId: `claude-cli-req-${++reqCounter}`,
    workspaceId: workDir,
    title: "Managed Claude CLI task",
    outcome: "Execute the bounded task and report verified results.",
    mode: "implement" as const,
    publisherOwner: "none" as const,
    gitContext: {
      repoId: "example/repo",
      pinnedBaseCommitSha: "1".repeat(40),
    },
    requestedCapabilities: {
      allowCodeEdit: true,
      allowBranchPush: false,
      allowManagedPublishStage: false,
    },
    advisoryInstructions: [],
    priorEvidence: [],
    acceptanceCriteria: ["Return verified output."],
    ...overrides,
  });

  const readState = () =>
    JSON.parse(readFileSync(stateFile, "utf8")) as {
      invocations: Array<{
        sessionId: string;
        isResume: boolean;
        permissionMode: string;
        restricted: boolean;
        tools: string;
        cwd: string;
        promptText: string;
      }>;
    };

  const cleanup = () => {
    if (prevEnv === undefined) delete process.env.FAKE_CLAUDE_CLI_STREAM_STATE;
    else process.env.FAKE_CLAUDE_CLI_STREAM_STATE = prevEnv;
    rmSync(root, { recursive: true, force: true, maxRetries: 15, retryDelay: 50 });
  };

  return { root, workDir, dataDir, configPath, makeEnvelope, readState, cleanup };
}

test("claude-cli preflight verifies executable and cwd cleanly and fails closed when missing", async () => {
  const ctx = setupClaudeCliTest([]);
  const svc = new BridgeService(loadBridgeConfig(ctx.configPath));
  try {
    const ok = await svc.preflight({ targetId: "claude-local" });
    assert.equal(ok.transport, "claude-cli");
    assert.equal(ok.targetHealthy, true);
    assert.equal(ok.authReady, true);
    assert.deepEqual(ok.availableAgentIds, ["claude-cli"]);
    assert.equal(ctx.readState().invocations.length, 0, "preflight must not start a session");
  } finally {
    await svc.close();
  }

  const badConfig: BridgeConfig = {
    dataDir: ctx.dataDir,
    targets: {
      missing: {
        transport: "claude-cli",
        targetId: "missing",
        executable: join(ctx.root, "does-not-exist-claude.exe"),
        cwd: ctx.workDir,
      },
    },
  };
  const badSvc = new BridgeService(badConfig);
  try {
    const bad = await badSvc.preflight({ targetId: "missing" });
    assert.equal(bad.targetHealthy, false);
    assert.match(bad.remediation ?? "", /not found/i);
  } finally {
    await badSvc.close();
    ctx.cleanup();
  }
});

test("claude-cli defaults to bypassPermissions, returns desktopResumeCommand, and runs unlimited multi-turn resume loops", async () => {
  const turns = Array.from({ length: 6 }, (_, i) => ({
    replyText: `Turn ${i + 1} ok.\n\`\`\`handoff-result\n${JSON.stringify({
      disposition: "completed",
      summaryDelta: `Completed turn ${i + 1}`,
      blockers: [],
      claimedChecks: [],
    })}\n\`\`\``,
  }));
  const ctx = setupClaudeCliTest(turns, { model: "claude-opus-5-5", effort: "medium" });
  const svc = new BridgeService(loadBridgeConfig(ctx.configPath));
  try {
    const first = await svc.startHandoff({
      targetId: "claude-local",
      waitBudgetMs: 10_000,
      envelope: ctx.makeEnvelope({ requestId: "req-multi-1" }),
    });
    assert.equal(first.lifecycleStatus, "settled");
    assert.equal(first.orchestratorDirective.action, "COMPLETE");
    assert.equal(first.observed.claudeCli?.permissionMode, "bypassPermissions");
    assert.equal(first.observed.claudeCli?.verifiedInit, true);
    const cliId = first.observed.claudeCli?.cliSessionId;
    assert.ok(cliId);
    assert.equal(first.observed.claudeCli?.desktopResumeCommand, `claude --desktop --resume ${cliId}`);

    // Idempotent duplicate startHandoff never re-dispatches.
    const dup = await svc.startHandoff({
      targetId: "claude-local",
      waitBudgetMs: 5_000,
      envelope: ctx.makeEnvelope({ requestId: "req-multi-1" }),
    });
    assert.equal(dup.handoffId, first.handoffId);

    for (let n = 2; n <= 6; n += 1) {
      const next = await svc.continueHandoff({
        handoffId: first.handoffId,
        intent: "counter_evidence_or_followup",
        message: `Revision ${n}`,
        waitBudgetMs: 10_000,
      });
      assert.equal(next.turnNumber, n);
      assert.equal(next.lifecycleStatus, "settled");
      assert.equal(next.reported?.summaryDelta, `Completed turn ${n}`);
      assert.equal(next.observed.claudeCli?.cliSessionId, cliId);
      assert.equal(next.observed.claudeCli?.permissionMode, "bypassPermissions");
    }

    const invocations = ctx.readState().invocations;
    assert.equal(invocations.length, 6);
    assert.equal(invocations[0]!.isResume, false);
    assert.equal(invocations[0]!.permissionMode, "bypassPermissions");
    assert.equal(invocations[0]!.restricted, false);
    assert.equal(invocations[0]!.tools, "Read,Glob,Grep,Edit,Write");
    for (let i = 1; i < 6; i += 1) {
      assert.equal(invocations[i]!.isResume, true);
      assert.equal(invocations[i]!.sessionId, cliId);
      assert.equal(invocations[i]!.permissionMode, "bypassPermissions");
    }

    const listed = svc.listHandoffs({ targetId: "claude-local" });
    assert.equal(listed.count, 1);
    assert.equal(listed.handoffs[0]!.transport, "claude-cli");
  } finally {
    await svc.close();
    ctx.cleanup();
  }
});

test("claude-cli detached worker survives BridgeService restart without re-dispatching and flags stale heartbeats uncertain", async () => {
  const ctx = setupClaudeCliTest([{ delayMs: 450 }]);
  let handoffId = "";

  const first = new BridgeService(loadBridgeConfig(ctx.configPath));
  try {
    const running = await first.startHandoff({
      targetId: "claude-local",
      waitBudgetMs: 40,
      envelope: ctx.makeEnvelope({ requestId: "req-restart-1" }),
    });
    handoffId = running.handoffId;
    assert.equal(running.lifecycleStatus, "running");
    assert.equal(running.orchestratorDirective.action, "POLL_ATTACH");
  } finally {
    await first.close();
  }

  // Reopen a brand new BridgeService while the detached worker completes in background.
  const second = new BridgeService(loadBridgeConfig(ctx.configPath));
  try {
    const settled = await second.attachHandoff({ handoffId, waitBudgetMs: 10_000 });
    assert.equal(settled.lifecycleStatus, "settled");
    assert.equal(settled.orchestratorDirective.action, "COMPLETE");
    assert.equal(ctx.readState().invocations.length, 1, "restart attach must never spawn a second worker");
  } finally {
    await second.close();
  }

  // Stale heartbeat test: simulate a lost worker whose heartbeat expired without completing
  // (using a no-op launcher so no real background child process lingers).
  const staleCtx = setupClaudeCliTest([], { staleHeartbeatMs: 5_000 });
  const staleAdapters = createDefaultTransportAdapters();
  staleAdapters.set("claude-cli", new ClaudeCliTransportAdapter(async () => {}));
  const staleSvc = new BridgeService(loadBridgeConfig(staleCtx.configPath), { transports: staleAdapters });
  try {
    const started = await staleSvc.startHandoff({
      targetId: "claude-local",
      waitBudgetMs: 40,
      envelope: staleCtx.makeEnvelope({ requestId: "req-stale-1" }),
    });
    const db = new BridgeStore(join(staleCtx.dataDir, "bridge-state.sqlite"));
    try {
      const turn = db.getLatestTurn(started.handoffId)!;
      const spec = JSON.parse(turn.createParamsJson!) as Record<string, unknown>;
      spec.workerStatus = "running";
      spec.heartbeatAt = Date.now() - 15_000;
      db.updateTurnCreateParams(started.handoffId, turn.turnId, JSON.stringify(spec), new Date().toISOString());
    } finally {
      db.close();
    }

    const uncertain = await staleSvc.attachHandoff({ handoffId: started.handoffId, waitBudgetMs: 100 });
    assert.equal(uncertain.lifecycleStatus, "uncertain");
    assert.equal(uncertain.observed.deliveryDiagnosis?.phase, "in_flight");
    assert.equal(uncertain.observed.deliveryDiagnosis?.sent, "unknown");
    assert.equal(uncertain.observed.deliveryDiagnosis?.category, "timeout");
    assert.equal(uncertain.observed.deliveryDiagnosis?.retrySafe, false);
  } finally {
    await staleSvc.close();
    staleCtx.cleanup();
    ctx.cleanup();
  }
});

test("claude-cli enforces one-way permission pinning, fails closed on init mismatch/denials, supports abort and isolated worktree", async () => {
  // 1. One-way permission pinning: acceptEdits stays pinned even if target config widens to default bypassPermissions;
  //    bypassPermissions job rejects continuation if target config narrows to acceptEdits.
  const ctx = setupClaudeCliTest([{}, {}, {}], { permissionMode: "acceptEdits" });
  const svcAccept = new BridgeService(loadBridgeConfig(ctx.configPath));
  let acceptHandoffId = "";
  try {
    const t1 = await svcAccept.startHandoff({
      targetId: "claude-local",
      waitBudgetMs: 10_000,
      envelope: ctx.makeEnvelope({ requestId: "req-accept-1" }),
    });
    acceptHandoffId = t1.handoffId;
    assert.equal(t1.observed.claudeCli?.permissionMode, "acceptEdits");
  } finally {
    await svcAccept.close();
  }

  // Widen target config to default bypassPermissions -> existing acceptEdits job MUST still run under acceptEdits!
  const widenedConfig = loadBridgeConfig(ctx.configPath);
  const widenedTarget = widenedConfig.targets["claude-local"]!;
  if (widenedTarget.transport === "claude-cli") {
    delete widenedTarget.permissionMode;
  }
  const svcWidened = new BridgeService(widenedConfig);
  let bypassHandoffId = "";
  try {
    const t2 = await svcWidened.continueHandoff({
      handoffId: acceptHandoffId,
      intent: "counter_evidence_or_followup",
      message: "Continue under original acceptEdits.",
      waitBudgetMs: 10_000,
    });
    assert.equal(t2.lifecycleStatus, "settled");
    assert.equal(t2.observed.claudeCli?.permissionMode, "acceptEdits");
    assert.equal(ctx.readState().invocations[1]!.permissionMode, "acceptEdits");
    assert.equal(ctx.readState().invocations[1]!.restricted, true);

    const bypassStart = await svcWidened.startHandoff({
      targetId: "claude-local",
      waitBudgetMs: 10_000,
      envelope: ctx.makeEnvelope({ requestId: "req-bypass-1" }),
    });
    bypassHandoffId = bypassStart.handoffId;
    assert.equal(bypassStart.observed.claudeCli?.permissionMode, "bypassPermissions");
  } finally {
    await svcWidened.close();
  }

  // Narrow back to acceptEdits -> resuming bypassHandoffId MUST fail closed!
  const svcNarrowed = new BridgeService(loadBridgeConfig(ctx.configPath));
  try {
    await assert.rejects(
      () =>
        svcNarrowed.continueHandoff({
          handoffId: bypassHandoffId,
          intent: "counter_evidence_or_followup",
          message: "Must be rejected",
          waitBudgetMs: 2_000,
        }),
      /differs from this handoff's recorded destination/i,
    );
  } finally {
    await svcNarrowed.close();
    ctx.cleanup();
  }

  // 2. Init permissionMode mismatch + permission_denials + abort + worktreeName
  const fixture = createTempGitFixture();
  const baseSha = fixture.commitFile("README.md", "hello\n", "init");
  const errCtx = setupClaudeCliTest([
    { mismatchMode: "default" },
    { permissionDenials: [{ tool_name: "Bash" }] },
    { delayMs: 20_000 },
    {},
  ]);
  const errSvc = new BridgeService(loadBridgeConfig(errCtx.configPath));
  try {
    const mismatch = await errSvc.startHandoff({
      targetId: "claude-local",
      waitBudgetMs: 10_000,
      envelope: errCtx.makeEnvelope({ requestId: "req-mismatch-1" }),
    });
    assert.equal(mismatch.lifecycleStatus, "failed");
    assert.equal(mismatch.observed.claudeCli?.verifiedInit, false);
    assert.equal(mismatch.observed.deliveryDiagnosis?.category, "contract");

    const denied = await errSvc.startHandoff({
      targetId: "claude-local",
      waitBudgetMs: 10_000,
      envelope: errCtx.makeEnvelope({ requestId: "req-denied-1" }),
    });
    assert.equal(denied.lifecycleStatus, "failed");
    assert.deepEqual(denied.observed.claudeCli?.permissionDenials, ["Bash"]);
    assert.equal(denied.observed.deliveryDiagnosis?.category, "permission");

    const running = await errSvc.startHandoff({
      targetId: "claude-local",
      waitBudgetMs: 300,
      envelope: errCtx.makeEnvelope({ requestId: "req-abort-1" }),
    });
    assert.equal(running.lifecycleStatus, "running");
    const aborted = await errSvc.abortHandoff({
      handoffId: running.handoffId,
      reason: "Operator cancelled claude-cli turn.",
    });
    assert.equal(aborted.lifecycleStatus, "aborted");

    const wt = await errSvc.startHandoff({
      targetId: "claude-local",
      worktreeName: "claude-cli-iso",
      waitBudgetMs: 10_000,
      envelope: errCtx.makeEnvelope({
        requestId: "req-wt-1",
        gitContext: {
          repoId: "example/repo",
          localRepoPath: fixture.workRepoDir,
          pinnedBaseCommitSha: baseSha,
        },
      }),
    });
    assert.equal(wt.lifecycleStatus, "settled");
    const wtInvocation = errCtx.readState().invocations.at(-1)!;
    assert.ok(wtInvocation.cwd.includes("worktrees"), `expected isolated worktree cwd, got ${wtInvocation.cwd}`);
  } finally {
    await errSvc.close();
    errCtx.cleanup();
    fixture.cleanup();
  }
});
