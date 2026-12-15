import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import {
  BridgeService,
  extractTextFromAcpxWatchMessage,
  loadAcpxRuntimeModule,
  loadBridgeConfig,
} from "../src/index.js";
import { targetFingerprint } from "../src/target-identity.js";
import { BridgeError, type AcpxTargetConfig, type HandoffEnvelopeV2 } from "../src/types.js";
import { createTempGitFixture } from "./helpers/git-fixture.js";

const FAKE_GH_CLI = resolve(process.cwd(), "test/helpers/fake-gh-cli.mjs");
const FAKE_ACPX_RUNTIME = resolve(process.cwd(), "test/helpers/fake-acpx-runtime.mjs");

function resultBlock(payload: Record<string, unknown>): string {
  return `Summary.\n\`\`\`handoff-result\n${JSON.stringify(payload, null, 2)}\n\`\`\``;
}

function setupAcpxTest(
  queuedTurns: Array<Record<string, unknown>>,
  targetOverrides: Partial<AcpxTargetConfig> = {},
) {
  const fixture = createTempGitFixture();
  const dataDir = mkdtempSync(join(tmpdir(), "clawhandoff-acpx-test-"));
  const stateFile = join(dataDir, "acpx-script.json");
  const statsFile = join(dataDir, "acpx-stats.json");
  const ghStateFile = join(dataDir, "fake-gh-state.json");
  const configPath = join(dataDir, "bridge.json");

  const baseSha = fixture.commitFile("src/app.ts", "export const version = 1;\n", "base");
  fixture.git(["push", "origin", "main"]);
  writeFileSync(ghStateFile, JSON.stringify({ openPrs: [] }), "utf8");
  writeFileSync(stateFile, JSON.stringify({ queuedTurns }), "utf8");

  const target: AcpxTargetConfig = {
    transport: "acpx",
    targetId: "acpx-codex",
    agent: "codex",
    cwd: fixture.workRepoDir,
    acpxRuntimePath: FAKE_ACPX_RUNTIME,
    ...targetOverrides,
  };

  writeFileSync(
    configPath,
    JSON.stringify({
      dataDir,
      ghCliPath: FAKE_GH_CLI,
      defaultPublisherOwner: "local",
      targets: {
        [target.targetId]: target,
      },
    }),
    "utf8",
  );

  const prevEnv = {
    FAKE_GH_STATE_FILE: process.env.FAKE_GH_STATE_FILE,
    FAKE_ACPX_STATE_FILE: process.env.FAKE_ACPX_STATE_FILE,
    FAKE_ACPX_STATS_FILE: process.env.FAKE_ACPX_STATS_FILE,
  };
  process.env.FAKE_GH_STATE_FILE = ghStateFile;
  process.env.FAKE_ACPX_STATE_FILE = stateFile;
  process.env.FAKE_ACPX_STATS_FILE = statsFile;

  const restoreEnv = () => {
    for (const [key, value] of Object.entries(prevEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };

  const makeEnvelope = (overrides: Partial<HandoffEnvelopeV2> = {}): HandoffEnvelopeV2 => ({
    schemaVersion: "0.2",
    requestId: `acpx-req-${Math.random().toString(36).slice(2)}`,
    workspaceId: "ws",
    title: "Implement feature via acpx shared runtime",
    outcome: "Deliver verified candidate commit.",
    mode: "implement",
    publisherOwner: "local",
    gitContext: {
      repoId: "example/app",
      localRepoPath: fixture.workRepoDir,
      remoteUrlOrPath: fixture.originBareDir,
      pinnedBaseCommitSha: baseSha,
    },
    requestedCapabilities: {
      allowCodeEdit: true,
      allowBranchPush: true,
      allowManagedPublishStage: false,
    },
    acceptanceCriteria: ["Candidate commit builds on pinned base"],
    advisoryInstructions: [],
    priorEvidence: [],
    ...overrides,
  });

  const readStats = () => JSON.parse(readFileSync(statsFile, "utf8")) as Record<string, any>;

  return { fixture, dataDir, configPath, baseSha, target, makeEnvelope, readStats, restoreEnv };
}

test("acpx loader: missing optional runtime returns TARGET_UNAVAILABLE with install remediation", async () => {
  await assert.rejects(
    () => loadAcpxRuntimeModule(resolve(process.cwd(), "test/helpers/does-not-exist-acpx.mjs")),
    (err: unknown) =>
      err instanceof BridgeError &&
      err.code === "TARGET_UNAVAILABLE" &&
      Boolean(err.remediation?.includes("npm install acpx")),
  );
});

test("acpx watch parser: extracts agent_message_chunk text and ignores agent_thought_chunk", () => {
  const thought = extractTextFromAcpxWatchMessage({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      update: {
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "internal reasoning" },
      },
    },
  });
  const output = extractTextFromAcpxWatchMessage({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "visible reply" },
      },
    },
  });
  assert.equal(thought, "");
  assert.equal(output, "visible reply");
});

test("acpx preflight: validates runtime availability, custom command overrides, and targetFingerprint", async () => {
  const ctx = setupAcpxTest([], {
    agent: "my-custom-agent",
    command: "custom-acp-bin",
    args: ["--stdio"],
    sessionName: "team-a",
  });
  const service = new BridgeService(loadBridgeConfig(ctx.configPath));
  try {
    const preflight = await service.preflight({ targetId: "acpx-codex" });
    assert.equal(preflight.transport, "acpx");
    assert.equal(preflight.targetHealthy, true);
    assert.equal(preflight.authReady, true);
    assert.equal(preflight.agentFound, true);
    assert.ok(preflight.availableAgentIds.includes("my-custom-agent"));

    const stats = ctx.readStats();
    assert.deepEqual(stats.registryOverrides[0], {
      "my-custom-agent": ["custom-acp-bin", "--stdio"],
    });

    const fp1 = targetFingerprint(ctx.target);
    const fp2 = targetFingerprint({ ...ctx.target, sessionName: "team-b" });
    assert.notEqual(fp1, fp2);
  } finally {
    await service.close();
    ctx.restoreEnv();
  }
});

test("acpx lifecycle: isolated worktree execution, thought filtering, Git verification, and continue turn", async () => {
  const ctx = setupAcpxTest([
    {
      thoughtText: "Should not leak into rawReplyText",
      replyText: resultBlock({
        disposition: "needs_evidence",
        summaryDelta: "Investigated codebase; ready to patch once confirmed.",
        blockers: ["Need confirmation on edge case"],
        claimedChecks: [],
      }),
    },
    {
      thoughtText: "Applying patch in worktree",
      writeWorktreeCommit: {
        file: "src/app.ts",
        content: "export const version = 2;\n",
        message: "feat: bump version to 2",
        branch: "acpx/bump-v2",
        pushToOrigin: true,
      },
      replyText: resultBlock({
        disposition: "completed",
        candidateCommitSha: "__HEAD_SHA__",
        candidateRef: "acpx/bump-v2",
        summaryDelta: "Implemented version bump in isolated worktree.",
        blockers: [],
        claimedChecks: [{ command: "pnpm test", exitCode: 0 }],
      }),
    },
  ]);

  const service = new BridgeService(loadBridgeConfig(ctx.configPath));
  try {
    const first = await service.startHandoff({
      targetId: "acpx-codex",
      worktreeName: "acpx-bump",
      waitBudgetMs: 3_000,
      envelope: ctx.makeEnvelope(),
    });
    assert.equal(first.lifecycleStatus, "settled");
    assert.equal(first.orchestratorDirective.action, "CONTINUE_AUTONOMOUSLY");
    assert.ok(first.remoteSessionKey?.startsWith("acpx:codex#"));
    assert.ok(!first.rawReplyText?.includes("Should not leak"));

    const second = await service.continueHandoff({
      handoffId: first.handoffId,
      intent: "counter_evidence_or_followup",
      message: "Confirmed — apply the patch and push.",
      waitBudgetMs: 3_000,
    });
    assert.equal(second.lifecycleStatus, "settled");
    assert.equal(second.observed.reachableRefVerified, true);
    assert.equal(second.observed.baseIsAncestor, true);
    assert.equal(second.orchestratorDirective.action, "PUBLISH_LOCALLY");
    assert.ok(!second.rawReplyText?.includes("Applying patch in worktree"));

    const stats = ctx.readStats();
    assert.equal(stats.startTurnCalls, 2);
    assert.ok(stats.seenCwds.some((cwd: string) => cwd.includes("worktrees")));
  } finally {
    await service.close();
    ctx.restoreEnv();
  }
});

test("acpx restart recovery: second BridgeService recovers an in-flight turn via shared journal without re-dispatching", async () => {
  const ctx = setupAcpxTest([
    {
      delayMs: 220,
      thoughtText: "Journal thought must be ignored",
      replyText: resultBlock({
        disposition: "completed",
        summaryDelta: "Recovered seamlessly after bridge restart.",
        blockers: [],
        claimedChecks: [],
      }),
    },
  ]);

  const first = new BridgeService(loadBridgeConfig(ctx.configPath));
  let handoffId = "";
  try {
    const started = await first.startHandoff({
      targetId: "acpx-codex",
      waitBudgetMs: 40,
      envelope: ctx.makeEnvelope({
        mode: "investigate",
        publisherOwner: "none",
        requestedCapabilities: { allowCodeEdit: false, allowBranchPush: false, allowManagedPublishStage: false },
      }),
    });
    handoffId = started.handoffId;
    assert.equal(started.lifecycleStatus, "running");
    assert.equal(started.orchestratorDirective.action, "POLL_ATTACH");
  } finally {
    await first.close();
  }

  // Second BridgeService opens fresh on the same SQLite DB while the shared acpx turn is still in-flight.
  const second = new BridgeService(loadBridgeConfig(ctx.configPath));
  try {
    const stillRunning = await second.attachHandoff({
      handoffId,
      waitBudgetMs: 40,
    });
    assert.equal(stillRunning.lifecycleStatus, "running");
    assert.equal(stillRunning.orchestratorDirective.action, "POLL_ATTACH");

    const attached = await second.attachHandoff({
      handoffId,
      waitBudgetMs: 3_000,
    });
    assert.equal(attached.lifecycleStatus, "settled");
    assert.equal(attached.orchestratorDirective.action, "COMPLETE");
    assert.equal(attached.reported?.summaryDelta, "Recovered seamlessly after bridge restart.");
    assert.ok(!attached.rawReplyText?.includes("Journal thought must be ignored"));

    const stats = ctx.readStats();
    assert.equal(stats.startTurnCalls, 1, "restart recovery must never dispatch a second prompt");
    assert.ok(stats.findSessionCalls >= 1);
    assert.ok(stats.watchSessionCalls >= 1);
    assert.ok(stats.shutdownCalls >= 1);
  } finally {
    await second.close();
    ctx.restoreEnv();
  }
});

test("acpx abort and reply-less completion: cancels active turn cleanly and fails empty replies", async () => {
  const ctx = setupAcpxTest([
    {
      delayMs: 5_000,
      replyText: "should be cancelled",
    },
    {
      delayMs: 10,
      replyText: "",
    },
  ]);

  const service = new BridgeService(loadBridgeConfig(ctx.configPath));
  try {
    const running = await service.startHandoff({
      targetId: "acpx-codex",
      waitBudgetMs: 30,
      envelope: ctx.makeEnvelope({
        mode: "investigate",
        requestedCapabilities: { allowCodeEdit: false, allowBranchPush: false, allowManagedPublishStage: false },
      }),
    });
    assert.equal(running.lifecycleStatus, "running");

    const aborted = await service.abortHandoff({
      handoffId: running.handoffId,
      reason: "Operator cancelled acpx turn.",
    });
    assert.equal(aborted.lifecycleStatus, "aborted");

    const empty = await service.startHandoff({
      targetId: "acpx-codex",
      waitBudgetMs: 2_000,
      envelope: ctx.makeEnvelope({
        mode: "investigate",
        requestedCapabilities: { allowCodeEdit: false, allowBranchPush: false, allowManagedPublishStage: false },
      }),
    });
    assert.equal(empty.lifecycleStatus, "failed");
    assert.equal(empty.dispatchState, "failed");
    assert.equal(empty.observed.deliveryDiagnosis?.phase, "post_send");
    assert.equal(empty.observed.deliveryDiagnosis?.sent, "yes");
    assert.equal(empty.observed.deliveryDiagnosis?.category, "provider_error");
    assert.equal(empty.observed.deliveryDiagnosis?.retrySafe, false);
  } finally {
    await service.close();
    ctx.restoreEnv();
  }
});

test("acpx session controls: applies configured modeId and model once per session and wraps errors", async () => {
  const ctx = setupAcpxTest(
    [
      {
        delayMs: 10,
        replyText: resultBlock({
          disposition: "completed",
          summaryDelta: "turn 1 done",
          blockers: [],
          claimedChecks: [],
        }),
      },
      {
        delayMs: 10,
        replyText: resultBlock({
          disposition: "completed",
          summaryDelta: "turn 2 done",
          blockers: [],
          claimedChecks: [],
        }),
      },
    ],
    {
      modeId: "architect",
      model: "gpt-5.4",
    },
  );

  const service = new BridgeService(loadBridgeConfig(ctx.configPath));
  try {
    const first = await service.startHandoff({
      targetId: "acpx-codex",
      waitBudgetMs: 2_000,
      envelope: ctx.makeEnvelope({
        mode: "investigate",
        publisherOwner: "none",
        requestedCapabilities: { allowCodeEdit: false, allowBranchPush: false, allowManagedPublishStage: false },
      }),
    });
    assert.equal(first.lifecycleStatus, "settled");
    const cont = await service.continueHandoff({
      handoffId: first.handoffId,
      intent: "counter_evidence_or_followup",
      message: "Confirm turn 2.",
      waitBudgetMs: 2_000,
    });
    assert.equal(cont.lifecycleStatus, "settled");

    const stats = ctx.readStats();
    assert.equal(stats.setModeCalls.length, 1);
    assert.equal(stats.setModeCalls[0].mode, "architect");
    assert.equal(stats.setModelCalls.length, 1);
    assert.equal(stats.setModelCalls[0].model, "gpt-5.4");
  } finally {
    await service.close();
    ctx.restoreEnv();
  }
});
