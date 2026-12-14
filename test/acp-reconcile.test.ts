import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { BridgeService, loadBridgeConfig, resolveAcpLaunchCommand } from "../src/index.js";
import { BridgeError, type HandoffEnvelopeV2 } from "../src/types.js";
import { GitVerifier } from "../src/git-verifier.js";
import { BridgeStore } from "../src/store.js";
import { createTempGitFixture } from "./helpers/git-fixture.js";

const FAKE_GH_CLI = resolve(process.cwd(), "test/helpers/fake-gh-cli.mjs");
const FAKE_ACP_AGENT = resolve(process.cwd(), "test/helpers/fake-acp-agent.mjs");

function resultBlock(payload: Record<string, unknown>): string {
  return `Done.\n\`\`\`handoff-result\n${JSON.stringify(payload, null, 2)}\n\`\`\``;
}

const needsEvidence = resultBlock({
  disposition: "needs_evidence",
  summaryDelta: "Read the issue; need the reporter's timeline.",
  blockers: ["Timeline missing"],
  claimedChecks: [],
});

function assertLateObservationIgnored(store: BridgeStore, { handoffId, turnId }: { handoffId: string; turnId: string }) {
  const turn = store.getLatestTurn(handoffId);
  const session = store.getSession(handoffId);
  assert.equal(turn?.turnId, turnId);
  store.updateTurnObservation({
    handoffId, turnId,
    observed: { reachableRefVerified: false, reconciledPrState: "unknown" },
    directive: { action: "POLL_ATTACH", reason: "stale observer timeout", remainingTurnBudget: null },
    errorText: "stale observer timeout",
    now: "2099-01-01T00:00:00.000Z",
  });
  assert.deepEqual(store.getLatestTurn(handoffId), turn);
  assert.deepEqual(store.getSession(handoffId), session);
}

function setup(queuedPrompts: Array<Record<string, unknown>>) {
  const fixture = createTempGitFixture();
  const dataDir = mkdtempSync(join(tmpdir(), "clawhandoff-acp-reconcile-"));
  const acpStateFile = join(dataDir, "acp-state.json");
  const ghStateFile = join(dataDir, "fake-gh-state.json");
  const configPath = join(dataDir, "bridge.json");
  const baseSha = fixture.commitFile("src/app.ts", "export const a = 1;\n", "base");
  fixture.git(["push", "origin", "main"]);
  writeFileSync(ghStateFile, JSON.stringify({ openPrs: [] }), "utf8");
  writeFileSync(acpStateFile, JSON.stringify({ sessions: {}, queuedPrompts }), "utf8");
  writeFileSync(
    configPath,
    JSON.stringify({
      dataDir,
      ghCliPath: FAKE_GH_CLI,
      defaultPublisherOwner: "local",
      targets: {
        codex: {
          transport: "acp",
          targetId: "codex",
          agent: "codex",
          command: process.execPath,
          args: [FAKE_ACP_AGENT, acpStateFile],
          cwd: fixture.workRepoDir,
        },
      },
    }),
    "utf8",
  );
  const envelope: HandoffEnvelopeV2 = {
    schemaVersion: "0.2",
    requestId: `acp-reconcile-${Math.random().toString(36).slice(2)}`,
    workspaceId: "ws",
    title: "Investigate an app-owned replacement deadlock",
    outcome: "Report a design for the root-cause fix.",
    mode: "investigate",
    publisherOwner: "local",
    gitContext: {
      repoId: "example/app",
      localRepoPath: fixture.workRepoDir,
      remoteUrlOrPath: fixture.originBareDir,
      pinnedBaseCommitSha: baseSha,
    },
    requestedCapabilities: { allowCodeEdit: false, allowBranchPush: false, allowManagedPublishStage: false },
    acceptanceCriteria: ["A design is reported"],
    advisoryInstructions: [],
    priorEvidence: [],
  } as HandoffEnvelopeV2;
  const prevGh = process.env.FAKE_GATEWAY_STATE_FILE;
  process.env.FAKE_GATEWAY_STATE_FILE = ghStateFile;
  return {
    config: loadBridgeConfig(configPath),
    dataDir,
    envelope,
    restoreEnv: () => {
      if (prevGh === undefined) delete process.env.FAKE_GATEWAY_STATE_FILE;
      else process.env.FAKE_GATEWAY_STATE_FILE = prevGh;
    },
  };
}

test("ACP: a prompt that ends without any reply settles as failed, and the handoff continues", async () => {
  // The first prompt ends with end_turn and no text, as an agent does when every model failed auth.
  const ctx = setup([{ delayMs: 20, replyText: "" }, { delayMs: 20, replyText: needsEvidence }]);
  const service = new BridgeService(ctx.config);
  const independentStore = new BridgeStore(join(ctx.dataDir, "bridge-state.sqlite"));
  try {
    const started = await service.startHandoff({ targetId: "codex", waitBudgetMs: 5_000, envelope: ctx.envelope });
    assert.equal(started.lifecycleStatus, "failed");
    assert.match(started.observed.verificationNotes?.join(" ") ?? "", /ended without a reply \(stopReason=end_turn\)/);
    assertLateObservationIgnored(independentStore, started);

    const next = await service.continueHandoff({
      handoffId: started.handoffId,
      intent: "counter_evidence_or_followup",
      message: "The login is fixed. Please start again.",
      waitBudgetMs: 5_000,
    });
    assert.equal(next.turnNumber, 2);
    assert.equal(next.lifecycleStatus, "settled");
    assert.equal(next.reported?.disposition, "needs_evidence");
  } finally {
    independentStore.close();
    await service.close();
    ctx.restoreEnv();
  }
});

test("an exact reply survives failed verification and restart without another prompt or PR write", async (t) => {
  const reply = resultBlock({ disposition: "completed", summaryDelta: "Completed the review.", candidateRef: "main", claimedChecks: [], blockers: [] });
  const ctx = setup([{ delayMs: 600, replyText: reply }]);
  let checks = 0;
  const verify = t.mock.method(GitVerifier.prototype, "verifyCandidate", async () => {
    checks++;
    throw new BridgeError("GIT_VERIFICATION_FAILED", "rev-parse timed out");
  });
  const first = new BridgeService(ctx.config);
  let restarted: BridgeService | undefined;
  let other: BridgeService | undefined;
  const independentStore = new BridgeStore(join(ctx.dataDir, "bridge-state.sqlite"));
  let firstClosed = false;
  try {
    const started = await first.startHandoff({ targetId: "codex", waitBudgetMs: 0, maxAutonomousTurns: 8, envelope: ctx.envelope });
    assert.equal(started.dispatchState, "dispatched");
    assert.ok(started.turnId);
    const args = { handoffId: started.handoffId, turnId: started.turnId };
    independentStore.markTurnUncertain({ ...args, errorText: "another observer lost the transport", now: new Date().toISOString() });
    const pending = await first.attachHandoff({ ...args, waitBudgetMs: 5_000 });
    assert.equal(pending.observed.reconciledPrState, "unknown");
    const db = new DatabaseSync(join(ctx.dataDir, "bridge-state.sqlite"));
    const url = "https://github.com/example/app/pull/41";
    try {
      db.prepare("UPDATE publication_ledger SET pr_state = 'open_verified', pr_url = ? WHERE handoff_id = ?").run(url, started.handoffId);
    } finally {
      db.close();
    }
    const blocked = await first.retryVerification(args);
    assert.equal(checks, 2);
    assert.equal(blocked.rawReplyText, reply);
    assert.equal(blocked.verificationPending, true);
    assert.match(blocked.verificationError ?? "", /timed out/);
    assert.equal(blocked.orchestratorDirective.action, "POLL_ATTACH");
    assert.equal(blocked.observed.reconciledPrState, "open_verified");
    assert.equal(blocked.observed.reconciledPrUrl, url);
    assert.equal(blocked.dispatchState, "uncertain");
    const now = new Date().toISOString();
    assertLateObservationIgnored(independentStore, blocked);
    assert.equal(independentStore.markAborted(args.handoffId, args.turnId, "late remote cancellation", now, blocked.dispatchState), false);
    independentStore.recordDispatched({ ...args, remoteSessionKey: "stale-session", runId: "stale-run", now });
    assert.deepEqual(first.inspectHandoff({ handoffId: args.handoffId, expectedTurnId: args.turnId }), blocked);
    assert.equal(blocked.orchestratorDirective.remainingTurnBudget, null);
    await first.close();
    firstClosed = true;
    restarted = new BridgeService(ctx.config);
    const acpFile = join(ctx.dataDir, "acp-state.json");
    const priorTransportState = readFileSync(acpFile, "utf8");
    assert.deepEqual(restarted.inspectHandoff(args), blocked);
    assert.equal(checks, 2);
    await assert.rejects(restarted.reconcileUncertainTurn({ ...args, expectedTurnId: started.turnId, reason: "Replay operator decision." }), /uncertain turn/);
    await assert.rejects(restarted.abortHandoff({ ...args, expectedTurnId: "stale-turn", localOnly: true }), /selected turn changed/);
    await assert.rejects(restarted.abortHandoff({ ...args, expectedTurnId: args.turnId }), /already replied/);
    await assert.rejects(restarted.continueHandoff({ ...args, intent: "authorize_publish", message: "publish now" }),
      (err: unknown) => err instanceof BridgeError && err.code === "BUSY_ACTIVE_TURN");
    await assert.rejects(restarted.retryVerification({ ...args, turnId: "another-turn" }), /earlier turn/);
    assert.equal((await restarted.retryVerification(args)).verificationPending, true);
    assert.equal(checks, 3);
    assert.equal(restarted.inspectHandoff(args).observed.reconciledPrUrl, url);
    verify.mock.restore();
    other = new BridgeService(ctx.config);
    const originalVerify = GitVerifier.prototype.verifyCandidate;
    const signal = new EventEmitter();
    const entered = once(signal, "entered");
    const released = once(signal, "release");
    let paused = false;
    t.mock.method(GitVerifier.prototype, "verifyCandidate", async function (this: GitVerifier, params: Parameters<typeof originalVerify>[0]) {
      if (!paused) {
        paused = true;
        signal.emit("entered");
        await released;
        throw new BridgeError("GIT_VERIFICATION_FAILED", "a later error from an outdated check");
      }
      return originalVerify.call(this, params);
    });
    const delayed = other.retryVerification(args);
    await entered;
    const done = await restarted.attachHandoff({ ...args, waitBudgetMs: 0 }).finally(() => signal.emit("release"));
    assert.deepEqual(await delayed, done);
    assert.equal(done.turnId, started.turnId);
    assert.equal(done.runId, started.runId);
    assert.equal(done.dispatchState, "settled");
    assert.equal(done.verificationPending, false);
    assert.equal(done.verificationError, undefined);
    assert.equal(done.rawReplyText, reply);
    assertLateObservationIgnored(independentStore, done);
    assert.equal(done.orchestratorDirective.remainingTurnBudget, null);
    assert.deepEqual(await restarted.retryVerification(args), done);
    assert.equal(readFileSync(acpFile, "utf8"), priorTransportState);
  } finally {
    if (!firstClosed) await first.close();
    independentStore.close();
    await other?.close();
    await restarted?.close();
    ctx.restoreEnv();
  }
});

test("inspection and selected-turn recovery never dispatch a prepared prompt", async (t) => {
  const ctx = setup([{ replyText: needsEvidence }]);
  const service = new BridgeService(ctx.config);
  const acpFile = join(ctx.dataDir, "acp-state.json");
  const before = readFileSync(acpFile, "utf8");
  let handoffId = "";
  // Model a restart between recording the intent and making the first transport call.
  const pause = t.mock.method(service, "attachHandoff", async (args: { handoffId: string }) => {
    handoffId = args.handoffId;
    throw new Error("test pause before dispatch");
  });
  try {
    await assert.rejects(service.startHandoff({ targetId: "codex", envelope: ctx.envelope }), /pause before dispatch/);
    pause.mock.restore();
    const prepared = service.inspectHandoff({ handoffId });
    assert.equal(prepared.dispatchState, "prepared");
    assert.equal(prepared.verificationPending, false);
    await assert.rejects(service.retryVerification({ handoffId, turnId: prepared.turnId }), /no reply/);
    await assert.rejects(service.reconcileUncertainTurn({ handoffId, expectedTurnId: prepared.turnId, reason: "Operator inspected local state." }), /uncertain turn/);
    assert.deepEqual(service.inspectHandoff({ handoffId }), prepared);
    assert.equal(readFileSync(acpFile, "utf8"), before);
  } finally {
    await service.close();
    ctx.restoreEnv();
  }
});

test("ACP: an uncertain turn after a bridge restart can be closed with a reason and continued in the same session", async () => {
  // The first prompt is still running when the bridge process exits, so the next process cannot find it.
  const ctx = setup([{ delayMs: 60_000, replyText: "never delivered" }, { delayMs: 20, replyText: needsEvidence }]);
  const first = new BridgeService(ctx.config);
  const started = await first.startHandoff({ targetId: "codex", waitBudgetMs: 200, envelope: ctx.envelope });
  assert.equal(started.lifecycleStatus, "running");
  await first.close();

  const second = new BridgeService(ctx.config);
  try {
    const attached = await second.attachHandoff({ handoffId: started.handoffId, waitBudgetMs: 200 });
    assert.equal(attached.lifecycleStatus, "uncertain");

    await assert.rejects(
      second.continueHandoff({
        handoffId: started.handoffId,
        intent: "counter_evidence_or_followup",
        message: "Try again.",
        waitBudgetMs: 1_000,
      }),
      (err: unknown) => err instanceof BridgeError && err.code === "BUSY_ACTIVE_TURN",
    );
    await assert.rejects(
      second.reconcileUncertainTurn({ handoffId: started.handoffId, reason: "ok" }),
      (err: unknown) => err instanceof BridgeError && err.code === "INVALID_INPUT",
    );

    const closed = await second.reconcileUncertainTurn({
      handoffId: started.handoffId,
      reason: "Gateway log shows the run failed before any model replied; no repository change.",
    });
    assert.equal(closed.lifecycleStatus, "failed");
    assert.match(closed.observed.verificationNotes?.join(" ") ?? "", /Closed by the operator as failed/);

    const next = await second.continueHandoff({
      handoffId: started.handoffId,
      intent: "counter_evidence_or_followup",
      message: "Please start again.",
      waitBudgetMs: 5_000,
    });
    assert.equal(next.turnNumber, 2);
    assert.equal(next.remoteSessionKey, started.remoteSessionKey);
    assert.equal(next.lifecycleStatus, "settled");
  } finally {
    await second.close();
    ctx.restoreEnv();
  }
});

test("reconcile refuses an uncertain turn that authorized publication", async () => {
  const ctx = setup([{ delayMs: 60_000, replyText: "never delivered" }]);
  const first = new BridgeService(ctx.config);
  const started = await first.startHandoff({ targetId: "codex", waitBudgetMs: 200, envelope: ctx.envelope });
  await first.close();

  const db = new DatabaseSync(join(ctx.dataDir, "bridge-state.sqlite"));
  db.prepare("UPDATE handoff_turns SET kind = 'authorize_publish' WHERE handoff_id = ?").run(started.handoffId);
  db.close();

  const second = new BridgeService(ctx.config);
  try {
    await second.attachHandoff({ handoffId: started.handoffId, waitBudgetMs: 200 });
    await assert.rejects(
      second.reconcileUncertainTurn({
        handoffId: started.handoffId,
        reason: "Checked the chat; nothing seems to have happened.",
      }),
      (err: unknown) => err instanceof BridgeError && err.code === "PUBLISH_GATE_BLOCKED",
    );
  } finally {
    await second.close();
    ctx.restoreEnv();
  }
});

test("reconcile ignores a publication record older than the uncertain turn, and refuses one written during it", async () => {
  const ctx = setup([
    { delayMs: 60_000, replyText: "never delivered" },
    { delayMs: 60_000, replyText: "never delivered either" },
  ]);
  const first = new BridgeService(ctx.config);
  const older = await first.startHandoff({ targetId: "codex", waitBudgetMs: 200, envelope: ctx.envelope });
  const newer = await first.startHandoff({
    targetId: "codex",
    waitBudgetMs: 200,
    envelope: { ...ctx.envelope, requestId: `${ctx.envelope.requestId}-b` },
  });
  await first.close();

  // An earlier turn reported an existing pull request (stored as uncertain_in_flight) long before
  // the uncertain turn; on the other handoff the record changed after the turn went out.
  const db = new DatabaseSync(join(ctx.dataDir, "bridge-state.sqlite"));
  const setLedger = (handoffId: string, updatedAt: string) => {
    const res = db
      .prepare("UPDATE publication_ledger SET pr_state = 'uncertain_in_flight', updated_at = ? WHERE handoff_id = ?")
      .run(updatedAt, handoffId);
    if (res.changes === 0) {
      db.prepare(
        "INSERT INTO publication_ledger (handoff_id, repo_id, pr_state, updated_at) VALUES (?, 'example/app', 'uncertain_in_flight', ?)",
      ).run(handoffId, updatedAt);
    }
  };
  setLedger(older.handoffId, "2000-01-01T00:00:00.000Z");
  setLedger(newer.handoffId, "2999-01-01T00:00:00.000Z");
  db.close();

  const second = new BridgeService(ctx.config);
  try {
    const reason = "Gateway log shows the run failed before any model replied; no repository change.";
    const closed = await second.reconcileUncertainTurn({ handoffId: older.handoffId, reason });
    assert.equal(closed.lifecycleStatus, "failed");
    await assert.rejects(
      second.reconcileUncertainTurn({ handoffId: newer.handoffId, reason }),
      (err: unknown) => err instanceof BridgeError && err.code === "RECONCILIATION_UNCERTAIN",
    );
  } finally {
    await second.close();
    ctx.restoreEnv();
  }
});

test("ACP: interaction_ user questions are cancelled even under approve-all while tool permissions still pass", async () => {
  const ctx = setup([
    {
      delayMs: 20,
      permissionRequests: [
        {
          toolCallId: "interaction_choice_1",
          kind: "other",
          title: "Choose deployment environment",
          options: [
            { optionId: "staging", name: "Staging", kind: "allow_once" },
            { optionId: "prod", name: "Production", kind: "allow_once" },
          ],
        },
        {
          toolCallId: "tc_edit_1",
          kind: "edit",
          title: "edit: src/app.ts",
        },
      ],
      replyText: needsEvidence,
    },
  ]);
  const acpStateFile = join(ctx.dataDir, "acp-state.json");
  const service = new BridgeService(ctx.config);
  try {
    const res = await service.startHandoff({ targetId: "codex", waitBudgetMs: 5_000, envelope: ctx.envelope });
    assert.equal(res.lifecycleStatus, "settled");
    const state = JSON.parse(readFileSync(acpStateFile, "utf8")) as {
      permissionOutcomes?: Array<{ kind?: string; outcome?: { outcome?: string; optionId?: string } }>;
    };
    assert.equal(state.permissionOutcomes?.length, 2);
    // Antigravity interaction_ question MUST be cancelled instead of auto-selecting an answer under approve-all.
    assert.deepEqual(state.permissionOutcomes?.[0]?.outcome, { outcome: "cancelled" });
    // Ordinary tool permission MUST still be approved under approve-all.
    assert.equal(state.permissionOutcomes?.[1]?.outcome?.outcome, "selected");
  } finally {
    await service.close();
    ctx.restoreEnv();
  }
});

test("ACP: resolveAcpLaunchCommand includes antigravity, goose, deepseek-harness, devin, and octomind presets", () => {
  const agy = resolveAcpLaunchCommand({ transport: "acp", targetId: "agy", agent: "antigravity" });
  assert.equal(agy.agentLabel, "antigravity");
  assert.equal(agy.command, process.platform === "win32" ? "agy_acp_server.exe" : "agy_acp_server.par");
  assert.deepEqual(
    resolveAcpLaunchCommand({ transport: "acp", targetId: "goose", agent: "goose" }),
    { agentLabel: "goose", command: "goose", args: ["acp"] },
  );
  assert.deepEqual(
    resolveAcpLaunchCommand({ transport: "acp", targetId: "dsh", agent: "deepseek-harness" }),
    { agentLabel: "deepseek-harness", command: "dsh", args: ["--profile", "acp"] },
  );
  assert.deepEqual(
    resolveAcpLaunchCommand({ transport: "acp", targetId: "devin", agent: "devin" }),
    { agentLabel: "devin", command: "devin", args: ["acp"] },
  );
  assert.deepEqual(
    resolveAcpLaunchCommand({ transport: "acp", targetId: "octo", agent: "octomind" }),
    { agentLabel: "octomind", command: "octomind", args: ["acp"] },
  );
});
