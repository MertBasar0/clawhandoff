import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { BridgeService } from "../src/bridge-service.js";
import type { BackgroundObservation } from "../src/background-observation.js";
import { loadBridgeConfig } from "../src/config.js";
import { PEER_PREFIX, PEER_SUFFIX } from "../src/claude-design-transcript.js";
import type { BridgeConfig, HandoffResultEnvelopeV2 } from "../src/types.js";

const FAKE_CLAUDE_CLI = resolve(process.cwd(), "test/helpers/fake-claude-cli.mjs");
const CLI_ENTRYPOINT = resolve(process.cwd(), "dist/cli.js");

interface SyntheticChat {
  desktopSessionId: string;
  cliSessionId: string;
  title: string;
  cwd: string;
  pid: number;
  startedAt: number;
  ref: string;
  permissionMode: string;
  inboundPolicy?: "accept" | "hold" | "refuse";
  completedTurns: number;
  lastFocusedAt: number;
  metadataFile: string;
  transcriptFile: string;
}

function createDesignLab(options: {
  chatAPermissionMode?: string;
  chatAInboundPolicy?: "accept" | "hold" | "refuse";
  duplicateTitle?: boolean;
  extraUnallowlistedDuplicate?: boolean;
} = {}) {
  const root = mkdtempSync(join(tmpdir(), "clawhandoff-design-lab-"));
  const dataDir = join(root, "bridge-data");
  const sessionDir = join(root, "claude-sessions", "acct-1", "org-1");
  const transcriptDir = join(root, "claude-projects", "proj-1");
  const controlDir = join(root, "control");
  const workspaceA = join(root, "workspace-a");
  const workspaceB = join(root, "workspace-b");
  const stateFile = join(root, "fake-claude-state.json");
  const configFile = join(root, "bridge-config.json");

  for (const dir of [dataDir, sessionDir, transcriptDir, controlDir, workspaceA, workspaceB]) {
    mkdirSync(dir, { recursive: true });
  }

  const chatA: SyntheticChat = {
    desktopSessionId: `local_${randomUUID()}`,
    cliSessionId: randomUUID(),
    title: "Synthetic Design Chat A",
    cwd: workspaceA,
    pid: 41001,
    startedAt: 1_765_320_000_000,
    ref: "aa1101",
    permissionMode: options.chatAPermissionMode ?? "default",
    inboundPolicy: options.chatAInboundPolicy,
    completedTurns: 2,
    lastFocusedAt: 1_765_320_010_000,
    metadataFile: "",
    transcriptFile: "",
  };
  chatA.metadataFile = join(sessionDir, `${chatA.desktopSessionId}.json`);
  chatA.transcriptFile = join(transcriptDir, `${chatA.cliSessionId}.jsonl`);

  const chatB: SyntheticChat = {
    desktopSessionId: `local_${randomUUID()}`,
    cliSessionId: randomUUID(),
    title: options.duplicateTitle ? chatA.title : "Synthetic Control Chat B",
    cwd: workspaceB,
    pid: 41002,
    startedAt: 1_765_320_001_000,
    ref: "bb2202",
    permissionMode: "default",
    completedTurns: 1,
    // Chat B is actively focused/selected in Desktop UI!
    lastFocusedAt: 1_765_320_999_000,
    metadataFile: "",
    transcriptFile: "",
  };
  chatB.metadataFile = join(sessionDir, `${chatB.desktopSessionId}.json`);
  chatB.transcriptFile = join(transcriptDir, `${chatB.cliSessionId}.jsonl`);

  const writeChatMetadata = (chat: SyntheticChat) => {
    writeFileSync(
      chat.metadataFile,
      JSON.stringify(
        {
          sessionId: chat.desktopSessionId,
          cliSessionId: chat.cliSessionId,
          title: chat.title,
          cwd: chat.cwd,
          isArchived: false,
          permissionMode: chat.permissionMode,
          completedTurns: chat.completedTurns,
          lastFocusedAt: chat.lastFocusedAt,
          lastAssistantUuid: null,
          lastAssistantCliSessionId: null,
          ...(chat.inboundPolicy
            ? { sessionSettings: { crossSessionInbound: chat.inboundPolicy } }
            : {}),
        },
        null,
        2,
      ),
    );
  };

  writeChatMetadata(chatA);
  writeChatMetadata(chatB);
  writeFileSync(chatA.transcriptFile, "");
  writeFileSync(chatB.transcriptFile, "");

  const agents = [
    {
      name: chatA.title,
      sessionId: chatA.cliSessionId,
      pid: chatA.pid,
      startedAt: chatA.startedAt,
      kind: "interactive",
      status: "idle",
      cwd: chatA.cwd,
      ref: chatA.ref,
    },
    {
      name: chatB.title,
      sessionId: chatB.cliSessionId,
      pid: chatB.pid,
      startedAt: chatB.startedAt,
      kind: "interactive",
      status: "idle",
      cwd: chatB.cwd,
      ref: chatB.ref,
    },
  ];
  if (options.extraUnallowlistedDuplicate) {
    agents.push({
      name: chatA.title,
      sessionId: randomUUID(),
      pid: 41099,
      startedAt: 1_765_320_002_000,
      kind: "interactive",
      status: "idle",
      cwd: join(root, "private-other"),
      ref: "cc3303",
    });
  }

  writeFileSync(stateFile, JSON.stringify({ version: "2.1.337 (Claude Code)", agents, sends: [], senderBehavior: {} }, null, 2));

  const config: BridgeConfig = {
    configFilePath: configFile,
    dataDir,
    targets: {
      "claude-design": {
        transport: "desktop",
        provider: "claude",
        targetId: "claude-design",
        allowedSessionIds: [chatA.desktopSessionId, chatB.desktopSessionId],
        sessionDirectory: join(root, "claude-sessions"),
        transcriptDirectories: [join(root, "claude-projects")],
        executable: process.execPath,
        executableArgs: [FAKE_CLAUDE_CLI, "--state", stateFile],
        controlDirectory: controlDir,
        senderTimeoutMs: 15_000,
      },
    },
  };
  writeFileSync(configFile, JSON.stringify({ dataDir, targets: config.targets }, null, 2));

  const readFakeState = () => JSON.parse(readFileSync(stateFile, "utf8")) as {
    version: string;
    agents: Array<Record<string, unknown>>;
    sends: Array<{ recipientName: string; recipientCliSessionId: string; msgId: string; body: string; to: string }>;
    senderBehavior: Record<string, unknown>;
  };

  const updateFakeState = (fn: (s: ReturnType<typeof readFakeState>) => void) => {
    const s = readFakeState();
    fn(s);
    writeFileSync(stateFile, JSON.stringify(s, null, 2));
  };

  const appendPeerTurnStart = (
    chat: SyntheticChat,
    msgId: string,
    body: string,
    turnId = randomUUID(),
    permissionMode = chat.permissionMode,
  ) => {
    const inputUuid = randomUUID();
    const wrapped = `<cross-session-message from="sender#1" from-name="sender" from-mode="prompting">\n${body}\n</cross-session-message>`;
    appendFileSync(
      chat.transcriptFile,
      JSON.stringify({
        type: "user",
        sessionId: chat.cliSessionId,
        uuid: inputUuid,
        parentUuid: null,
        isMeta: true,
        permissionMode,
        turnPromptId: turnId,
        origin: {
          kind: "peer",
          from: "sender#1",
          name: "sender",
          verifiedLocal: true,
          fromMode: "prompting",
          msg_id: msgId,
          body,
        },
        message: { content: PEER_PREFIX + wrapped + PEER_SUFFIX },
      }) + "\n",
    );
    return { turnId, inputUuid };
  };

  const appendTool = (
    chat: SyntheticChat,
    parentUuid: string,
    turnId: string,
    toolName: string,
    toolInput: Record<string, unknown>,
    opts: { toolUseId?: string; isError?: boolean; resultContent?: string } = {},
  ) => {
    const toolUseId = opts.toolUseId ?? `toolu_${randomUUID().slice(0, 8)}`;
    const callUuid = randomUUID();
    const resultUuid = randomUUID();
    appendFileSync(
      chat.transcriptFile,
      [
        JSON.stringify({
          type: "assistant",
          sessionId: chat.cliSessionId,
          uuid: callUuid,
          parentUuid,
          turnPromptId: turnId,
          message: {
            id: `msg_${callUuid.slice(0, 8)}`,
            stop_reason: "tool_use",
            content: [{ type: "tool_use", id: toolUseId, name: toolName, input: toolInput }],
          },
        }),
        JSON.stringify({
          type: "user",
          sessionId: chat.cliSessionId,
          uuid: resultUuid,
          parentUuid: callUuid,
          sourceToolAssistantUUID: callUuid,
          promptId: turnId,
          turnPromptId: turnId,
          message: {
            content: [
              {
                type: "tool_result",
                tool_use_id: toolUseId,
                content: opts.resultContent ?? "OK",
                is_error: opts.isError ?? false,
              },
            ],
          },
        }),
      ].join("\n") + "\n",
    );
    return { toolUseId, callUuid, resultUuid };
  };

  const appendAssistantClose = (
    chat: SyntheticChat,
    parentUuid: string,
    turnId: string,
    text: string,
    closeTurn = true,
  ) => {
    const ansUuid = randomUUID();
    const msgId = `msg_final_${ansUuid.slice(0, 8)}`;
    const rows: unknown[] = [
      {
        type: "assistant",
        sessionId: chat.cliSessionId,
        uuid: ansUuid,
        parentUuid,
        turnPromptId: turnId,
        message: {
          id: msgId,
          ...(closeTurn ? { stop_reason: "end_turn" } : {}),
          content: [{ type: "text", text }],
        },
      },
    ];
    let lastUuid = ansUuid;
    if (closeTurn) {
      const stopUuid = randomUUID();
      rows.push({
        type: "system",
        sessionId: chat.cliSessionId,
        uuid: stopUuid,
        parentUuid: ansUuid,
        turnPromptId: turnId,
        subtype: "stop_hook_summary",
        hookErrors: [],
        preventedContinuation: false,
      });
      lastUuid = stopUuid;
      chat.completedTurns += 1;
      const meta = JSON.parse(readFileSync(chat.metadataFile, "utf8"));
      meta.completedTurns = chat.completedTurns;
      meta.lastAssistantUuid = ansUuid;
      meta.lastAssistantCliSessionId = chat.cliSessionId;
      writeFileSync(chat.metadataFile, JSON.stringify(meta, null, 2));
    }
    appendFileSync(chat.transcriptFile, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
    return { ansUuid, lastUuid };
  };

  return {
    root,
    dataDir,
    controlDir,
    workspaceA,
    workspaceB,
    stateFile,
    configFile,
    config,
    chatA,
    chatB,
    writeChatMetadata,
    readFakeState,
    updateFakeState,
    appendPeerTurnStart,
    appendTool,
    appendAssistantClose,
    cleanup: () => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }),
  };
}

test("Scenario 1 (MCP + Service): Two allowlisted chats, B selected, target A receives 1 message, B receives 0, no UI focus needed", async () => {
  const lab = createDesignLab();
  try {
    const briefPath = join(lab.workspaceA, "brief.md");
    writeFileSync(briefPath, "# Synthetic HUD Brief\n");

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [CLI_ENTRYPOINT, "--config", lab.configFile],
    });
    const client = new Client({ name: "design-acceptance-client", version: "1.0.0" });
    await client.connect(transport);
    try {
      const listRes = await client.callTool({
        name: "bridge_sessions_list",
        arguments: { targetId: "claude-design" },
      });
      const listed = JSON.parse((listRes.content as Array<{ text: string }>)[0]!.text) as {
        sessions: Array<{ sessionId: string; cliSessionId: string; title: string; canSend: boolean }>;
      };
      assert.equal(listed.sessions.length, 2);
      const foundA = listed.sessions.find((s) => s.title === lab.chatA.title);
      assert.ok(foundA && foundA.canSend);

      // Start design handoff targeting A by title + full ID + expectedCwd while B is focused!
      const startRes = await client.callTool({
        name: "bridge_handoff_start_existing",
        arguments: {
          targetId: "claude-design",
          existingSession: {
            title: lab.chatA.title,
            sessionId: lab.chatA.desktopSessionId,
            cliSessionId: lab.chatA.cliSessionId,
            expectedCwd: lab.workspaceA,
          },
          designTask: {
            requestId: "req-scenario-1",
            brief: "Review synthetic brief and decide first panel placement.",
            files: [briefPath],
          },
          waitBudgetMs: 0,
        },
      });
      assert.notEqual(startRes.isError, true);
      const started = JSON.parse((startRes.content as Array<{ text: string }>)[0]!.text) as HandoffResultEnvelopeV2;
      assert.equal(started.lifecycleStatus, "running");
      assert.equal(started.foregroundEvidence, undefined);

      // Verify exact send counts: A = 1, B = 0!
      const fakeAfterSend = lab.readFakeState();
      assert.equal(fakeAfterSend.sends.filter((s) => s.recipientCliSessionId === lab.chatA.cliSessionId).length, 1);
      assert.equal(fakeAfterSend.sends.filter((s) => s.recipientCliSessionId === lab.chatB.cliSessionId).length, 0);

      // Simulate user switching focus again on B while A processes the request in the background!
      lab.chatB.lastFocusedAt = Date.now() + 60_000;
      lab.writeChatMetadata(lab.chatB);

      const sent = fakeAfterSend.sends[0]!;
      const { turnId, inputUuid } = lab.appendPeerTurnStart(lab.chatA, sent.msgId, sent.body);
      const read1 = lab.appendTool(lab.chatA, inputUuid, turnId, "Read", { file_path: briefPath });
      lab.appendAssistantClose(
        lab.chatA,
        read1.resultUuid,
        turnId,
        "Tasarım kararı: Durum rozetini üst çubuktan sol kenar çubuğuna taşıyoruz.",
        true,
      );

      const attachRes = await client.callTool({
        name: "bridge_handoff_attach",
        arguments: { handoffId: started.handoffId, waitBudgetMs: 0 },
      });
      const settled = JSON.parse((attachRes.content as Array<{ text: string }>)[0]!.text) as HandoffResultEnvelopeV2;
      assert.equal(settled.lifecycleStatus, "settled");
      assert.equal(settled.orchestratorDirective.action, "COMPLETE");
      const cd = settled.observed.claudeDesign!;
      assert.equal(cd.milestones.senderAccepted.observed, true);
      assert.equal(cd.milestones.senderAccepted.providerMessageId, sent.msgId);
      assert.equal(cd.milestones.requestVisibleInReceiver.observed, true);
      assert.equal(cd.milestones.filesOpened.ratio, "1/1");
      assert.equal(cd.milestones.designStarted.observed, true);
      assert.equal(cd.milestones.designStarted.basis, "design_decision");
      assert.equal(cd.milestones.turnClosed.observed, true);
      assert.equal(cd.milestones.turnClosed.providerTurnId, turnId);
      assert.equal(lab.readFakeState().sends.length, 1);
    } finally {
      await client.close();
    }
  } finally {
    lab.cleanup();
  }
});

test("opt-in Claude observer follows the same pending turn through restart and preserves its terminal receipt", async () => {
  const lab = createDesignLab();
  let service: BridgeService | undefined;
  try {
    const target = lab.config.targets["claude-design"]!;
    assert.ok(target.transport === "desktop");
    target.observeForeground = true;
    writeFileSync(lab.configFile, JSON.stringify({ dataDir: lab.dataDir, targets: lab.config.targets }));
    const config = loadBridgeConfig(lab.configFile);
    const request = {
      targetId: target.targetId,
      existingSession: { sessionId: lab.chatA.desktopSessionId },
      designTask: { requestId: "req-observe-claude", brief: "Decide the first panel layout.", files: [] },
      waitBudgetMs: 0,
    };
    const runId = randomUUID();
    let startedAt = 0;
    let key: string[] | undefined;
    let starts = 0;
    let stops = 0;
    const foregroundObserver: Pick<BackgroundObservation, "begin" | "finish"> = {
      async begin(root, id, binding, alreadyStarted) {
        if (!alreadyStarted) {
          starts++;
          assert.equal(lab.readFakeState().sends.length, 0);
          assert.match(id, /^[0-9a-f-]{36}$/);
          assert.match(binding, /^[0-9a-f]{64}$/);
          key = [root, id, binding];
          startedAt = Date.now() - 500;
        }
        assert.deepEqual([root, id, binding], key);
        return { state: "observing", runId, startedAt, deadlineAt: startedAt + 180_000 };
      },
      async finish(root, id, binding) {
        stops++;
        assert.deepEqual([root, id, binding], key);
        const terminalAt = Date.now();
        return {
          state: "completed", runId, startedAt, terminalAt, endedAt: terminalAt, elapsedMs: terminalAt - startedAt,
          samples: 20, events: 1, classification: "other", providerTransitions: 0, diagnosticTransitions: 0,
          otherTransitions: 1, ambiguousTransitions: 0, nativeFinalSha256: "c".repeat(64),
          transitionTiming: { entries: [{ offsetMs: 12, owner: "unrelated" }], omitted: 0 },
        };
      },
    };

    service = new BridgeService(config, { foregroundObserver });
    const pending = await service.startExistingHandoff(request);
    assert.equal(pending.lifecycleStatus, "running");
    assert.equal(pending.foregroundEvidence?.state, "pending");
    assert.equal(stops, 0);
    const sent = lab.readFakeState().sends[0]!;
    assert.equal(sent.recipientCliSessionId, lab.chatA.cliSessionId);
    await service.close();
    service = undefined;

    const peer = lab.appendPeerTurnStart(lab.chatA, sent.msgId, sent.body);
    lab.appendAssistantClose(lab.chatA, peer.inputUuid, peer.turnId,
      "Tasarım kararı: Durum rozetini üst çubuktan sol kenar çubuğuna taşıyoruz.");
    const ids = { handoffId: pending.handoffId, expectedTurnId: pending.turnId };
    service = new BridgeService(config, { foregroundObserver });
    const result = await service.attachHandoff({ ...ids, waitBudgetMs: 0 });
    assert.equal(result.dispatchState, "settled");
    assert.equal(result.orchestratorDirective.action, "COMPLETE");
    assert.equal(result.observed.claudeDesign?.milestones.turnClosed.providerTurnId, peer.turnId);
    assert.equal(result.foregroundEvidence?.state, "verified");
    assert.equal(result.foregroundEvidence.phaseSummary.state, "recorded");
    assert.equal(result.foregroundEvidence.phaseSummary.counts?.startup?.unrelated, 1);
    await service.close();
    service = undefined;

    // Both calls must use the persisted result, even when observation is no longer available.
    service = new BridgeService(config, { foregroundObserver: {
      async begin() { return assert.fail("a terminal turn reopened observation"); },
      async finish() { return assert.fail("a terminal turn stopped observation twice"); },
    } });
    assert.deepEqual(service.inspectHandoff(ids).foregroundEvidence, result.foregroundEvidence);
    assert.deepEqual((await service.startExistingHandoff(request)).foregroundEvidence, result.foregroundEvidence);
    assert.deepEqual([starts, stops, lab.readFakeState().sends.length], [1, 1, 1]);
  } finally {
    await service?.close();
    lab.cleanup();
  }
});

test("Claude opt-in refuses missing foreground readiness before sending", async () => {
  const lab = createDesignLab();
  let service: BridgeService | undefined;
  try {
    const target = lab.config.targets["claude-design"]!;
    assert.ok(target.transport === "desktop");
    target.observeForeground = true;
    service = new BridgeService(lab.config, { foregroundObserver: {
      async begin() { return { state: "unknown", reason: "missing_predispatch_readiness" }; },
      async finish() { return assert.fail("no observer was armed"); },
    } });
    await assert.rejects(service.startExistingHandoff({
      targetId: target.targetId,
      existingSession: { sessionId: lab.chatA.desktopSessionId },
      designTask: { requestId: "req-no-foreground", brief: "Do not send without readiness.", files: [] },
      waitBudgetMs: 0,
    }), /foreground/i);
    assert.equal(lab.readFakeState().sends.length, 0);
  } finally {
    await service?.close();
    lab.cleanup();
  }
});

test("Scenario 2: Duplicate titles or target identity change after selection stops with 0 sends and names target to disambiguate", async () => {
  // 2a: Two allowlisted chats with duplicate title
  const dupLab = createDesignLab({ duplicateTitle: true });
  try {
    const svc = new BridgeService(dupLab.config);
    try {
      await assert.rejects(
        svc.startExistingHandoff({
          targetId: "claude-design",
          existingSession: { title: dupLab.chatA.title },
          designTask: { requestId: "req-dup-1", brief: "Duplicate title test", files: [] },
          waitBudgetMs: 0,
        }),
        (err: unknown) => {
          assert.match(String(err), /Ambiguous Claude chat selection/);
          assert.match(String(err), new RegExp(dupLab.chatA.desktopSessionId));
          assert.match(String(err), new RegExp(dupLab.chatB.desktopSessionId));
          return true;
        },
      );
      assert.equal(dupLab.readFakeState().sends.length, 0);
    } finally {
      await svc.close();
    }
  } finally {
    dupLab.cleanup();
  }

  // 2b: Unallowlisted live chat collides with allowlisted chat title
  const liveDupLab = createDesignLab({ extraUnallowlistedDuplicate: true });
  try {
    const svc = new BridgeService(liveDupLab.config);
    try {
      await assert.rejects(
        svc.startExistingHandoff({
          targetId: "claude-design",
          existingSession: {
            title: liveDupLab.chatA.title,
            sessionId: liveDupLab.chatA.desktopSessionId,
            cliSessionId: liveDupLab.chatA.cliSessionId,
          },
          designTask: { requestId: "req-dup-2", brief: "Live collision test", files: [] },
          waitBudgetMs: 0,
        }),
        /Duplicate live title collision/,
      );
      assert.equal(liveDupLab.readFakeState().sends.length, 0);
    } finally {
      await svc.close();
    }
  } finally {
    liveDupLab.cleanup();
  }

  // 2c: Target changes after selection (revision / cwd drift before send) AND mid-flight PID drift inside sender hook!
  const driftLab = createDesignLab();
  try {
    const svc = new BridgeService(driftLab.config);
    try {
      const snap = await svc.readSession({ targetId: "claude-design", title: driftLab.chatA.title });
      // Mutate target workspace after read
      driftLab.chatA.cwd = driftLab.workspaceB;
      driftLab.writeChatMetadata(driftLab.chatA);
      await assert.rejects(
        svc.startExistingHandoff({
          targetId: "claude-design",
          existingSession: {
            title: driftLab.chatA.title,
            sessionId: driftLab.chatA.desktopSessionId,
            expectedCwd: driftLab.workspaceA,
            expectedRevision: snap.revision,
          },
          designTask: { requestId: "req-drift-1", brief: "Drift test", files: [] },
          waitBudgetMs: 0,
        }),
        /differs from expected workspace|changed since it was selected/,
      );
      assert.equal(driftLab.readFakeState().sends.length, 0);

      // Restore cwd, now inject mid-flight PID change AFTER ListAgents and BEFORE SendMessage!
      driftLab.chatA.cwd = driftLab.workspaceA;
      driftLab.writeChatMetadata(driftLab.chatA);
      driftLab.updateFakeState((s) => {
        s.senderBehavior = {
          mutateAfterListAgents: {
            agents: s.agents.map((a) =>
              a.sessionId === driftLab.chatA.cliSessionId ? { ...a, pid: 99999 } : a,
            ),
          },
        };
      });
      const refused = await svc.startExistingHandoff({
        targetId: "claude-design",
        existingSession: {
          title: driftLab.chatA.title,
          sessionId: driftLab.chatA.desktopSessionId,
          cliSessionId: driftLab.chatA.cliSessionId,
          expectedCwd: driftLab.workspaceA,
        },
        designTask: { requestId: "req-drift-midflight", brief: "Mid-flight drift test", files: [] },
        waitBudgetMs: 0,
      });
      assert.equal(refused.lifecycleStatus, "failed");
      assert.equal(refused.observed.claudeDesign?.diagnosis.category, "local_pre_send_refusal");
      assert.equal(refused.observed.claudeDesign?.sendsRecorded, 0);
      assert.equal(driftLab.readFakeState().sends.length, 0);
    } finally {
      await svc.close();
    }
  } finally {
    driftLab.cleanup();
  }
});

test("Scenario 3: Concurrent identical calls, conflict rejection, disconnect after send, and second-process re-attach never resend", async () => {
  // 3a + 3b + 3c: Concurrent calls + conflict check + disconnect WITH transcript proof recovered by second process
  const lab = createDesignLab();
  try {
    lab.updateFakeState((s) => {
      s.senderBehavior = {
        disconnectAfterSend: true,
        appendTranscriptOnSend: true,
        targetTranscriptFile: lab.chatA.transcriptFile,
        targetMetadataFile: lab.chatA.metadataFile,
        replyText: "Tasarım kararı: Aksiyon çubuğunu üst alandan sağ panele taşıyoruz.",
      };
    });

    const svc1 = new BridgeService(lab.config);
    let handoffId = "";
    try {
      const req = {
        targetId: "claude-design",
        existingSession: {
          title: lab.chatA.title,
          sessionId: lab.chatA.desktopSessionId,
          cliSessionId: lab.chatA.cliSessionId,
          expectedCwd: lab.workspaceA,
        },
        designTask: {
          requestId: "req-concurrent-1",
          brief: "Concurrent idempotent design request",
          files: [],
        },
        waitBudgetMs: 0,
      };
      const [res1, res2] = await Promise.all([
        svc1.startExistingHandoff(req),
        svc1.startExistingHandoff(req),
      ]);
      assert.equal(res1.handoffId, res2.handoffId);
      handoffId = res1.handoffId;
      assert.equal(lab.readFakeState().sends.length, 1);

      // Same requestId with different target or content MUST throw explicit conflict with 0 new sends!
      await assert.rejects(
        svc1.startExistingHandoff({
          ...req,
          existingSession: { title: lab.chatB.title, sessionId: lab.chatB.desktopSessionId },
        }),
        /INVALID_CONTRACT_CONFLICT|already bound/,
      );
      await assert.rejects(
        svc1.startExistingHandoff({
          ...req,
          designTask: { ...req.designTask, brief: "Modified brief under same requestId" },
        }),
        /different brief/,
      );
      assert.equal(lab.readFakeState().sends.length, 1);
    } finally {
      await svc1.close();
    }

    // Second process re-opens the same DB and attaches: recovers the exact same turn without resending!
    const svc2 = new BridgeService(lab.config);
    try {
      const attached = await svc2.attachHandoff({ handoffId, waitBudgetMs: 0 });
      assert.equal(attached.lifecycleStatus, "settled");
      assert.equal(attached.observed.claudeDesign?.milestones.senderAccepted.recoveredFromTranscript, true);
      assert.equal(attached.observed.claudeDesign?.milestones.turnClosed.observed, true);
      assert.equal(attached.observed.claudeDesign?.milestones.designStarted.observed, true);
      assert.equal(attached.orchestratorDirective.remainingTurnBudget, null);
      await assert.rejects(
        svc2.continueHandoff({ handoffId, intent: "counter_evidence_or_followup", message: "Try another turn" }),
        { code: "INVALID_CONTRACT_CONFLICT" },
      );
      assert.equal(svc2.inspectHandoff({ handoffId, expectedTurnId: attached.turnId }).turnId, attached.turnId);
      assert.equal(lab.readFakeState().sends.length, 1);
    } finally {
      await svc2.close();
    }
  } finally {
    lab.cleanup();
  }

  // 3d: Disconnect after send WITHOUT transcript proof -> stays uncertain, re-open from second process never resends!
  const lostLab = createDesignLab();
  try {
    lostLab.updateFakeState((s) => {
      s.senderBehavior = {
        disconnectAfterSend: true,
        appendTranscriptOnSend: false,
      };
    });
    const svc1 = new BridgeService(lostLab.config);
    let lostHandoffId = "";
    try {
      const res = await svc1.startExistingHandoff({
        targetId: "claude-design",
        existingSession: { title: lostLab.chatA.title, expectedCwd: lostLab.workspaceA },
        designTask: { requestId: "req-lost-1", brief: "Lost receipt test", files: [] },
        waitBudgetMs: 0,
      });
      lostHandoffId = res.handoffId;
      assert.equal(res.lifecycleStatus, "uncertain");
      assert.equal(res.observed.claudeDesign?.diagnosis.category, "delivery_outcome_unknown");
      assert.equal(res.observed.claudeDesign?.milestones.designStarted.observed, false);
      assert.equal(lostLab.readFakeState().sends.length, 1);
    } finally {
      await svc1.close();
    }

    const svc2 = new BridgeService(lostLab.config);
    try {
      const reattached = await svc2.attachHandoff({ handoffId: lostHandoffId, waitBudgetMs: 0 });
      assert.equal(reattached.lifecycleStatus, "uncertain");
      assert.equal(reattached.observed.claudeDesign?.diagnosis.category, "delivery_outcome_unknown");
      assert.equal(lostLab.readFakeState().sends.length, 1);
    } finally {
      await svc2.close();
    }
  } finally {
    lostLab.cleanup();
  }
});

test("Scenario 4: 6 files (1 brief, 1 HTML, 2 design PNGs, 2 HUD PNGs) — exactly 2/6 verified, decoys/errors/other turns/claims ignored", async () => {
  const lab = createDesignLab();
  try {
    const files = [
      join(lab.workspaceA, "brief.md"),
      join(lab.workspaceA, "preview", "hud.html"),
      join(lab.workspaceA, "designs", "design-1.png"),
      join(lab.workspaceA, "designs", "design-2.png"),
      join(lab.workspaceA, "captures", "hud-1.png"),
      join(lab.workspaceA, "captures", "hud-2.png"),
    ];
    mkdirSync(join(lab.workspaceA, "preview"), { recursive: true });
    mkdirSync(join(lab.workspaceA, "designs"), { recursive: true });
    mkdirSync(join(lab.workspaceA, "captures"), { recursive: true });
    for (const f of files) writeFileSync(f, "synthetic");

    // Seed a PRIOR turn (before baseline) that read hud-1.png — MUST NOT count!
    const priorTurn = randomUUID();
    const priorUser = randomUUID();
    const priorCall = randomUUID();
    const priorRes = randomUUID();
    appendFileSync(
      lab.chatA.transcriptFile,
      [
        JSON.stringify({
          type: "user",
          sessionId: lab.chatA.cliSessionId,
          uuid: priorUser,
          parentUuid: null,
          turnPromptId: priorTurn,
          message: { content: "Earlier unrelated turn" },
        }),
        JSON.stringify({
          type: "assistant",
          sessionId: lab.chatA.cliSessionId,
          uuid: priorCall,
          parentUuid: priorUser,
          turnPromptId: priorTurn,
          message: {
            id: "msg_prior",
            content: [{ type: "tool_use", id: "toolu_prior_hud1", name: "Read", input: { file_path: files[4] } }],
          },
        }),
        JSON.stringify({
          type: "user",
          sessionId: lab.chatA.cliSessionId,
          uuid: priorRes,
          parentUuid: priorCall,
          turnPromptId: priorTurn,
          message: { content: [{ type: "tool_result", tool_use_id: "toolu_prior_hud1", is_error: false, content: "old" }] },
        }),
      ].join("\n") + "\n",
    );

    const svc = new BridgeService(lab.config);
    try {
      const started = await svc.startExistingHandoff({
        targetId: "claude-design",
        existingSession: { title: lab.chatA.title, expectedCwd: lab.workspaceA },
        designTask: {
          requestId: "req-six-files",
          brief: "Inspect brief, HTML, 2 design PNGs, and 2 HUD PNGs.",
          files,
        },
        waitBudgetMs: 0,
      });
      const sent = lab.readFakeState().sends[0]!;
      const { turnId, inputUuid } = lab.appendPeerTurnStart(lab.chatA, sent.msgId, sent.body);

      // 1. Valid Read of brief.md (relative path!)
      const r1 = lab.appendTool(lab.chatA, inputUuid, turnId, "Read", { file_path: "brief.md" });
      // 2. Valid Read of design-1.png
      const r2 = lab.appendTool(lab.chatA, r1.resultUuid, turnId, "Read", { file_path: files[2] });
      // 3. Decoy Read of same-named design-2.png in a DIFFERENT directory!
      const decoyPath = join(lab.root, "other-folder", "design-2.png");
      const r3 = lab.appendTool(lab.chatA, r2.resultUuid, turnId, "Read", { file_path: decoyPath });
      // 4. Failed Read of hud-1.png (is_error: true)
      const r4 = lab.appendTool(lab.chatA, r3.resultUuid, turnId, "Read", { file_path: files[4] }, { isError: true });
      // 5. Model claims it read ALL 6 files!
      lab.appendAssistantClose(
        lab.chatA,
        r4.resultUuid,
        turnId,
        "Altı dosyanın tamamını okudum, aldım.",
        true,
      );

      // 6. A LATER separate user turn reads hud-2.png — MUST NOT count for our turn!
      const laterTurn = randomUUID();
      const laterUser = randomUUID();
      appendFileSync(
        lab.chatA.transcriptFile,
        JSON.stringify({
          type: "user",
          sessionId: lab.chatA.cliSessionId,
          uuid: laterUser,
          parentUuid: null,
          turnPromptId: laterTurn,
          message: { content: "Follow-up unrelated user message" },
        }) + "\n",
      );
      lab.appendTool(lab.chatA, laterUser, laterTurn, "Read", { file_path: files[5] });

      const attached = await svc.attachHandoff({ handoffId: started.handoffId, waitBudgetMs: 0 });
      const cd = attached.observed.claudeDesign!;
      assert.equal(cd.milestones.filesOpened.verifiedCount, 2);
      assert.equal(cd.milestones.filesOpened.totalCount, 6);
      assert.equal(cd.milestones.filesOpened.pendingCount, 4);
      assert.equal(cd.milestones.filesOpened.ratio, "2/6");
      assert.equal(cd.milestones.filesOpened.files[0]!.status, "verified");
      assert.equal(cd.milestones.filesOpened.files[0]!.toolUseId, r1.toolUseId);
      assert.equal(cd.milestones.filesOpened.files[1]!.status, "awaiting_evidence");
      assert.equal(cd.milestones.filesOpened.files[2]!.status, "verified");
      assert.equal(cd.milestones.filesOpened.files[2]!.accessKind, "image_read");
      assert.equal(cd.milestones.filesOpened.files[3]!.status, "awaiting_evidence");
      assert.equal(cd.milestones.filesOpened.files[4]!.status, "failed_read");
      assert.equal(cd.milestones.filesOpened.files[4]!.failedAttempts.length, 1);
      assert.equal(cd.milestones.filesOpened.files[5]!.status, "awaiting_evidence");
      assert.ok(
        cd.milestones.filesOpened.unmatchedReads.some(
          (u) => u.reason === "different_directory_same_basename" && u.toolUseId === r3.toolUseId,
        ),
      );
      // Plain ack-only reply did NOT trigger designStarted!
      assert.equal(cd.milestones.designStarted.observed, false);
    } finally {
      await svc.close();
    }
  } finally {
    lab.cleanup();
  }
});

test("Scenario 5: Design start stays empty on ack/pre-existing output, flips on same-turn concrete decision or verified Write", async () => {
  // 5a: Ack-only reply with pre-existing output file on disk -> designStarted.observed === false
  const ackLab = createDesignLab();
  try {
    writeFileSync(join(ackLab.workspaceA, "existing-hud-proposal.html"), "<div>pre-existing</div>");
    const svc = new BridgeService(ackLab.config);
    try {
      const started = await svc.startExistingHandoff({
        targetId: "claude-design",
        existingSession: { title: ackLab.chatA.title, expectedCwd: ackLab.workspaceA },
        designTask: { requestId: "req-ack-only", brief: "Start HUD design", files: [] },
        waitBudgetMs: 0,
      });
      const sent = ackLab.readFakeState().sends[0]!;
      const { turnId, inputUuid } = ackLab.appendPeerTurnStart(ackLab.chatA, sent.msgId, sent.body);
      ackLab.appendAssistantClose(ackLab.chatA, inputUuid, turnId, "Aldım, şimdi başlıyorum.", true);

      const settled = await svc.attachHandoff({ handoffId: started.handoffId, waitBudgetMs: 0 });
      assert.equal(settled.lifecycleStatus, "settled");
      assert.equal(settled.observed.claudeDesign?.milestones.turnClosed.observed, true);
      assert.equal(settled.observed.claudeDesign?.milestones.designStarted.observed, false);
      assert.equal(settled.orchestratorDirective.action, "ESCALATE_TO_HUMAN");
      assert.ok(
        settled.observed.claudeDesign?.missingEvidence.includes("no_concrete_design_decision_or_first_output"),
      );
    } finally {
      await svc.close();
    }
  } finally {
    ackLab.cleanup();
  }

  // 5b: Incremental in-progress turn -> same-turn verified Write flips designStarted BEFORE turn close!
  const outputLab = createDesignLab();
  try {
    const svc = new BridgeService(outputLab.config);
    try {
      const outPath = join(outputLab.workspaceA, "hud-proposal-v1.html");
      const started = await svc.startExistingHandoff({
        targetId: "claude-design",
        existingSession: { title: outputLab.chatA.title, expectedCwd: outputLab.workspaceA },
        designTask: {
          requestId: "req-first-output",
          brief: "Draft first HUD proposal file",
          files: [],
          outputFiles: [outPath],
        },
        waitBudgetMs: 0,
      });
      const sent = outputLab.readFakeState().sends[0]!;
      const { turnId, inputUuid } = outputLab.appendPeerTurnStart(outputLab.chatA, sent.msgId, sent.body);

      // Step 1: Only ack so far while turn is open
      const step1 = outputLab.appendAssistantClose(outputLab.chatA, inputUuid, turnId, "Aldım, bakıyorum.", false);
      const mid1 = await svc.attachHandoff({ handoffId: started.handoffId, waitBudgetMs: 0 });
      assert.equal(mid1.lifecycleStatus, "running");
      assert.equal(mid1.observed.claudeDesign?.milestones.requestVisibleInReceiver.observed, true);
      assert.equal(mid1.observed.deliveryDiagnosis?.phase, "post_send");
      assert.equal(mid1.observed.deliveryDiagnosis?.sent, "yes");
      assert.equal(mid1.observed.deliveryDiagnosis?.category, "provider_busy");
      assert.equal(mid1.observed.deliveryDiagnosis?.retrySafe, false);
      assert.equal(mid1.observed.claudeDesign?.milestones.designStarted.observed, false);
      assert.equal(mid1.observed.claudeDesign?.milestones.turnClosed.observed, false);

      // Step 2: Same-turn successful Write produces first concrete output while turn is STILL OPEN!
      const w1 = outputLab.appendTool(outputLab.chatA, step1.ansUuid, turnId, "Write", {
        file_path: outPath,
        content: "<section class='hud'>v1</section>",
      });
      const mid2 = await svc.attachHandoff({ handoffId: started.handoffId, waitBudgetMs: 0 });
      assert.equal(mid2.lifecycleStatus, "running");
      assert.equal(mid2.observed.claudeDesign?.milestones.designStarted.observed, true);
      assert.equal(mid2.observed.claudeDesign?.milestones.designStarted.basis, "first_output");
      assert.equal(mid2.observed.claudeDesign?.milestones.designStarted.toolUseId, w1.toolUseId);
      assert.equal(mid2.observed.claudeDesign?.milestones.turnClosed.observed, false);
      assert.equal(mid2.observed.claudeDesign?.lastVerifiedStage, "design_started");

      // Step 3: Turn closes cleanly
      outputLab.appendAssistantClose(outputLab.chatA, w1.resultUuid, turnId, "İlk taslak hud-proposal-v1.html oluşturuldu.", true);
      const done = await svc.attachHandoff({ handoffId: started.handoffId, waitBudgetMs: 0 });
      assert.equal(done.lifecycleStatus, "settled");
      assert.equal(done.orchestratorDirective.action, "COMPLETE");
      assert.equal(done.observed.claudeDesign?.milestones.turnClosed.observed, true);
      assert.equal(done.observed.claudeDesign?.lastVerifiedStage, "turn_closed");
    } finally {
      await svc.close();
    }
  } finally {
    outputLab.cleanup();
  }
});

test("Scenario 6: Distinct diagnostics for permission mismatch, explicit rejection, provider timeout, observer wait expiry, and recovery on re-attach", async () => {
  // 6a: Observed permission mismatch (target in bypassPermissions vs prompting sender), later approved -> re-attach completes!
  const permLab = createDesignLab({ chatAPermissionMode: "bypassPermissions" });
  try {
    const svc1 = new BridgeService(permLab.config);
    let handoffId = "";
    try {
      const waiting = await svc1.startExistingHandoff({
        targetId: "claude-design",
        existingSession: { title: permLab.chatA.title, expectedCwd: permLab.workspaceA },
        designTask: { requestId: "req-perm-hold", brief: "Permission hold test", files: [] },
        waitBudgetMs: 0,
      });
      handoffId = waiting.handoffId;
      assert.equal(waiting.lifecycleStatus, "running");
      const diag = waiting.observed.claudeDesign!.diagnosis;
      assert.equal(diag.category, "observed_permission_mismatch");
      assert.equal(diag.permissionAssessment.status, "default_mode_mismatch");
      assert.equal(diag.providerDroppedAssumed, false);
      assert.equal(diag.observerWaitExpired, true);
      assert.equal(waiting.observed.claudeDesign!.milestones.designStarted.observed, false);
      assert.match(diag.operatorAction!, /bypassPermissions/);
      assert.match(diag.reattachCommand, new RegExp(handoffId));
    } finally {
      await svc1.close();
    }

    // User approves held message in Chat A, Claude produces concrete decision and closes turn.
    const sent = permLab.readFakeState().sends[0]!;
    const { turnId, inputUuid } = permLab.appendPeerTurnStart(permLab.chatA, sent.msgId, sent.body);
    permLab.appendAssistantClose(
      permLab.chatA,
      inputUuid,
      turnId,
      "Decision: Move the PR review counter from the top bar into the left compact rail.",
      true,
    );

    const svc2 = new BridgeService(permLab.config);
    try {
      const recovered = await svc2.attachHandoff({ handoffId, waitBudgetMs: 0 });
      assert.equal(recovered.lifecycleStatus, "settled");
      assert.equal(recovered.observed.claudeDesign?.diagnosis.category, "completed");
      assert.equal(recovered.observed.claudeDesign?.milestones.designStarted.observed, true);
      assert.equal(permLab.readFakeState().sends.length, 1);
    } finally {
      await svc2.close();
    }
  } finally {
    permLab.cleanup();
  }

  // 6b: Explicit provider rejection of SendMessage
  const rejLab = createDesignLab();
  try {
    rejLab.updateFakeState((s) => {
      s.senderBehavior = { rejectSend: true, rejectCode: "recipient_refused" };
    });
    const svc = new BridgeService(rejLab.config);
    try {
      const res = await svc.startExistingHandoff({
        targetId: "claude-design",
        existingSession: { title: rejLab.chatA.title, expectedCwd: rejLab.workspaceA },
        designTask: { requestId: "req-reject", brief: "Explicit rejection test", files: [] },
        waitBudgetMs: 0,
      });
      assert.equal(res.lifecycleStatus, "failed");
      assert.equal(res.observed.claudeDesign?.diagnosis.category, "provider_explicit_rejection");
      assert.equal(res.observed.claudeDesign?.milestones.designStarted.observed, false);
    } finally {
      await svc.close();
    }
  } finally {
    rejLab.cleanup();
  }

  // 6c: Explicit provider-reported timeout
  const toLab = createDesignLab();
  try {
    toLab.updateFakeState((s) => {
      s.senderBehavior = { timeoutSend: true };
    });
    const svc = new BridgeService(toLab.config);
    try {
      const res = await svc.startExistingHandoff({
        targetId: "claude-design",
        existingSession: { title: toLab.chatA.title, expectedCwd: toLab.workspaceA },
        designTask: { requestId: "req-timeout", brief: "Provider timeout test", files: [] },
        waitBudgetMs: 0,
      });
      assert.equal(res.lifecycleStatus, "uncertain");
      assert.equal(res.observed.claudeDesign?.diagnosis.category, "provider_reported_timeout");
      assert.equal(res.observed.claudeDesign?.milestones.designStarted.observed, false);
      // Re-attach shows original record without sending again!
      const re = await svc.attachHandoff({ handoffId: res.handoffId, waitBudgetMs: 0 });
      assert.equal(re.observed.claudeDesign?.diagnosis.category, "provider_reported_timeout");
      assert.equal(toLab.readFakeState().sends.length, 1);
    } finally {
      await svc.close();
    }
  } finally {
    toLab.cleanup();
  }

  // 6d: Compatible target (default/unset), observer waitBudgetMs expires before receiver processes -> NOT assumed dropped!
  const waitLab = createDesignLab();
  try {
    const svc = new BridgeService(waitLab.config);
    try {
      const res = await svc.startExistingHandoff({
        targetId: "claude-design",
        existingSession: { title: waitLab.chatA.title, expectedCwd: waitLab.workspaceA },
        designTask: { requestId: "req-wait-expiry", brief: "Observer wait expiry test", files: [] },
        waitBudgetMs: 0,
      });
      assert.equal(res.lifecycleStatus, "running");
      const diag = res.observed.claudeDesign!.diagnosis;
      assert.equal(diag.category, "awaiting_receiver_delivery");
      assert.equal(diag.observerWaitExpired, true);
      assert.equal(diag.providerDroppedAssumed, false);
      assert.equal(diag.permissionAssessment.status, "possible_unconfirmed");
      assert.equal(res.observed.claudeDesign!.milestones.designStarted.observed, false);
    } finally {
      await svc.close();
    }
  } finally {
    waitLab.cleanup();
  }

  // 6e: Explicit project-local crossSessionInbound="hold" / "refuse" observed without broadening global permissions
  const holdLab = createDesignLab({ chatAInboundPolicy: "hold" });
  try {
    const svc = new BridgeService(holdLab.config);
    try {
      const res = await svc.startExistingHandoff({
        targetId: "claude-design",
        existingSession: { title: holdLab.chatA.title, expectedCwd: holdLab.workspaceA },
        designTask: { requestId: "req-inbound-hold", brief: "Explicit hold setting test", files: [] },
        waitBudgetMs: 0,
      });
      assert.equal(res.lifecycleStatus, "running");
      assert.equal(res.observed.claudeDesign?.diagnosis.category, "observed_permission_hold");
      assert.equal(res.observed.claudeDesign?.diagnosis.permissionAssessment.status, "explicit_hold");
      assert.equal(res.observed.claudeDesign?.target.inboundPolicy, "hold");
      assert.equal(res.observed.claudeDesign?.milestones.designStarted.observed, false);
    } finally {
      await svc.close();
    }
  } finally {
    holdLab.cleanup();
  }
});

test("Cross-process concurrent CLI calls with identical requestId send at most once and converge on one handoffId", async () => {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const execFileAsync = promisify(execFile);
  const lab = createDesignLab();
  try {
    const briefPath = join(lab.workspaceA, "brief.md");
    writeFileSync(briefPath, "Cross-process concurrency brief\n");
    const taskFile = join(lab.root, "task.json");
    writeFileSync(
      taskFile,
      JSON.stringify({
        targetId: "claude-design",
        existingSession: {
          title: lab.chatA.title,
          sessionId: lab.chatA.desktopSessionId,
          cliSessionId: lab.chatA.cliSessionId,
          expectedCwd: lab.workspaceA,
        },
        designTask: {
          requestId: "req-cross-proc-1",
          brief: "Cross-process idempotent design task",
          files: [briefPath],
        },
        waitBudgetMs: 0,
      }),
    );

    const invoke = () =>
      execFileAsync(process.execPath, [CLI_ENTRYPOINT, "claude-design-send", "--config", lab.configFile, "--task", taskFile], {
        encoding: "utf8",
        windowsHide: true,
      }).then((r) => JSON.parse(r.stdout) as HandoffResultEnvelopeV2);

    const settled = await Promise.allSettled([invoke(), invoke()]);
    for (const s of settled) {
      if (s.status === "rejected") throw s.reason;
    }
    const [p1, p2] = settled.map((s) => (s as PromiseFulfilledResult<HandoffResultEnvelopeV2>).value) as [
      HandoffResultEnvelopeV2,
      HandoffResultEnvelopeV2,
    ];
    assert.equal(p1.handoffId, p2.handoffId);
    assert.equal(lab.readFakeState().sends.length, 1);

    // Scope isolation check: startHandoff (legacy non-existing path) refuses desktop targets; local-only enforced.
    const svc = new BridgeService(lab.config);
    try {
      await assert.rejects(
        svc.startExistingHandoff({
          targetId: "claude-design",
          existingSession: { title: lab.chatA.title },
          envelope: {
            schemaVersion: "0.2",
            requestId: "req-bad-scope",
            workspaceId: lab.workspaceA,
            title: "Disallowed publish scope",
            outcome: "Should be rejected because desktop design handoffs are local-only.",
            mode: "implement",
            publisherOwner: "remote_gated",
            gitContext: { repoId: "example/repo", pinnedBaseCommitSha: "1".repeat(40) },
            requestedCapabilities: { allowCodeEdit: true, allowBranchPush: true, allowManagedPublishStage: false },
            advisoryInstructions: [],
            priorEvidence: [],
            acceptanceCriteria: ["Never sent"],
          },
          waitBudgetMs: 0,
        }),
        /local-only/,
      );
      assert.equal(lab.readFakeState().sends.length, 1);
    } finally {
      await svc.close();
    }
  } finally {
    lab.cleanup();
  }
});

test("CLI E2E: Normal operator CLI commands (sessions-list, session-read, claude-design-send, handoff-attach, handoff-inspect)", () => {
  const lab = createDesignLab();
  try {
    const briefPath = join(lab.workspaceA, "brief.md");
    writeFileSync(briefPath, "CLI E2E brief\n");

    const runCli = (args: string[]) =>
      JSON.parse(
        execFileSync(process.execPath, [CLI_ENTRYPOINT, ...args], {
          encoding: "utf8",
          windowsHide: true,
        }),
      );

    const listed = runCli(["sessions-list", "--config", lab.configFile, "--target", "claude-design"]) as {
      sessions: Array<{ title: string; sessionId: string }>;
    };
    assert.equal(listed.sessions.length, 2);

    const readA = runCli([
      "session-read",
      "--config",
      lab.configFile,
      "--target",
      "claude-design",
      "--title",
      lab.chatA.title,
    ]) as { sessionId: string; cliSessionId: string };
    assert.equal(readA.sessionId, lab.chatA.desktopSessionId);

    const sentOut = runCli([
      "claude-design-send",
      "--config",
      lab.configFile,
      "--target",
      "claude-design",
      "--request-id",
      "req-cli-e2e-1",
      "--title",
      lab.chatA.title,
      "--expected-cwd",
      lab.workspaceA,
      "--brief",
      "Open brief.md and decide top-bar layout.",
      "--file",
      briefPath,
      "--wait-ms",
      "0",
    ]) as HandoffResultEnvelopeV2;
    assert.equal(sentOut.lifecycleStatus, "running");
    assert.equal(lab.readFakeState().sends.length, 1);

    // Complete A's turn in transcript
    const sent = lab.readFakeState().sends[0]!;
    const { turnId, inputUuid } = lab.appendPeerTurnStart(lab.chatA, sent.msgId, sent.body);
    const r1 = lab.appendTool(lab.chatA, inputUuid, turnId, "Read", { file_path: briefPath });
    lab.appendAssistantClose(
      lab.chatA,
      r1.resultUuid,
      turnId,
      '```design-decision\n{"decisions":[{"element":"PR badge","action":"move","from":"top bar","to":"left rail"}]}\n```',
      true,
    );

    const attached = runCli([
      "handoff-attach",
      "--config",
      lab.configFile,
      "--handoff-id",
      sentOut.handoffId,
      "--wait-ms",
      "0",
    ]) as HandoffResultEnvelopeV2;
    assert.equal(attached.lifecycleStatus, "settled");
    assert.equal(attached.observed.claudeDesign?.milestones.filesOpened.ratio, "1/1");
    assert.equal(attached.observed.claudeDesign?.milestones.designStarted.basis, "structured_design_decision");

    const inspected = runCli([
      "handoff-inspect",
      "--config",
      lab.configFile,
      "--handoff-id",
      sentOut.handoffId,
    ]) as HandoffResultEnvelopeV2;
    assert.equal(inspected.handoffId, sentOut.handoffId);
    assert.equal(inspected.lifecycleStatus, "settled");
    assert.equal(lab.readFakeState().sends.length, 1);
  } finally {
    lab.cleanup();
  }
});

test("Finding 1 (P1): same requestId rejects changed acceptanceCriteria or file label both in-flight and across SQLite re-open, preserves original, and keeps legacy records attachable by handoffId", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const lab = createDesignLab();
  try {
    const briefPath = join(lab.workspaceA, "brief.md");
    const imgPath = join(lab.workspaceA, "hud.png");
    writeFileSync(briefPath, "# Brief\n");
    writeFileSync(imgPath, "PNG");

    // Configure slight sender delay so Call 1 stays in-flight while conflicting Call 2 arrives.
    lab.updateFakeState((s) => {
      s.senderBehavior = { delayBeforeSendMs: 250 };
    });

    const baseRequest = {
      targetId: "claude-design",
      existingSession: {
        title: lab.chatA.title,
        sessionId: lab.chatA.desktopSessionId,
        cliSessionId: lab.chatA.cliSessionId,
        expectedCwd: lab.workspaceA,
      },
      designTask: {
        requestId: "req-f1-criteria-and-label",
        brief: "Inspect brief and HUD screenshot.",
        files: [
          { path: briefPath, kind: "brief" as const, label: "Ana brief" },
          { path: imgPath, kind: "image" as const, label: "Mevcut HUD" },
        ],
        acceptanceCriteria: ["üst gezinme"],
      },
      waitBudgetMs: 0,
    };

    const svc1 = new BridgeService(lab.config);
    let originalHandoffId = "";
    let originalTurnId = "";
    try {
      // 1a. Concurrent in-flight: identical call coalesces; changed acceptanceCriteria & changed label both conflict!
      const p1 = svc1.startExistingHandoff(baseRequest);
      const pSame = svc1.startExistingHandoff(baseRequest);
      const pChangedCriteria = svc1.startExistingHandoff({
        ...baseRequest,
        designTask: {
          ...baseRequest.designTask,
          acceptanceCriteria: ["yan gezinme"],
        },
      });
      const pChangedLabel = svc1.startExistingHandoff({
        ...baseRequest,
        designTask: {
          ...baseRequest.designTask,
          files: [
            { path: briefPath, kind: "brief", label: "Değiştirilmiş brief etiketi" },
            { path: imgPath, kind: "image", label: "Mevcut HUD" },
          ],
        },
      });

      await assert.rejects(pChangedCriteria, /INVALID_CONTRACT_CONFLICT|acceptanceCriteria/);
      await assert.rejects(pChangedLabel, /INVALID_CONTRACT_CONFLICT|label/);
      const [res1, resSame] = await Promise.all([p1, pSame]);
      assert.equal(res1.handoffId, resSame.handoffId);
      assert.equal(res1.turnNumber, resSame.turnNumber);
      assert.equal(res1.observed.claudeDesign!.turnId, resSame.observed.claudeDesign!.turnId);
      originalHandoffId = res1.handoffId;
      originalTurnId = res1.observed.claudeDesign!.turnId;
      assert.equal(lab.readFakeState().sends.length, 1);
    } finally {
      await svc1.close();
    }

    // 1b. Second process opening SQLite: changed acceptanceCriteria or file label MUST conflict; identical returns same handoffId & turnId!
    const svc2 = new BridgeService(lab.config);
    try {
      await assert.rejects(
        svc2.startExistingHandoff({
          ...baseRequest,
          designTask: {
            ...baseRequest.designTask,
            acceptanceCriteria: ["yan gezinme"],
          },
        }),
        /acceptanceCriteria/,
      );
      await assert.rejects(
        svc2.startExistingHandoff({
          ...baseRequest,
          designTask: {
            ...baseRequest.designTask,
            files: [
              { path: briefPath, kind: "brief", label: "Farklı etiket" },
              { path: imgPath, kind: "image", label: "Mevcut HUD" },
            ],
          },
        }),
        /label/,
      );

      // Positive control: identical request returns original handoffId and turnId with 0 extra sends!
      const identical = await svc2.startExistingHandoff(baseRequest);
      assert.equal(identical.handoffId, originalHandoffId);
      assert.equal(identical.observed.claudeDesign!.turnId, originalTurnId);
      assert.equal(lab.readFakeState().sends.length, 1);

      // Verify original stored prompt & contract were never altered.
      const inspected = svc2.inspectHandoff({ handoffId: originalHandoffId });
      assert.equal(inspected.handoffId, originalHandoffId);
      assert.equal(inspected.observed.claudeDesign!.turnId, originalTurnId);
    } finally {
      await svc2.close();
    }

    // 1c. Legacy persisted v1 record missing full prompt contract: new start conflicts, original remains attachable by handoffId!
    const { createHash } = await import("node:crypto");
    const { normalizeDesignPath } = await import("../src/claude-design-paths.js");
    const db = new DatabaseSync(join(lab.config.dataDir, "bridge-state.sqlite"));
    try {
      const row = db
        .prepare("SELECT envelope_json FROM handoff_sessions WHERE handoff_id = ?")
        .get(originalHandoffId) as { envelope_json: string };
      const parsedEnv = JSON.parse(row.envelope_json) as { claudeDesign?: Record<string, unknown> };
      delete parsedEnv.claudeDesign?.contractVersion;
      delete parsedEnv.claudeDesign?.acceptanceCriteria;
      delete parsedEnv.claudeDesign?.outputFiles;
      delete parsedEnv.claudeDesign?.outputDirectories;
      db.prepare("UPDATE handoff_sessions SET envelope_json = ? WHERE handoff_id = ?").run(
        JSON.stringify(parsedEnv),
        originalHandoffId,
      );
    } finally {
      db.close();
    }
    const claimPrefix = join(
      lab.controlDir,
      "claude-design-" +
        createHash("sha256")
          .update(JSON.stringify([lab.chatA.cliSessionId, originalHandoffId, originalTurnId]))
          .digest("hex"),
    );
    const claimObj = JSON.parse(readFileSync(claimPrefix + ".json", "utf8")) as {
      target: { targetId: string; executable: string; executableArgs?: string[]; executableSha256?: string };
      req: Record<string, unknown>;
      fingerprint: string;
    };
    delete claimObj.req.contractVersion;
    delete claimObj.req.outputFiles;
    delete claimObj.req.outputDirectories;
    const filesArr = claimObj.req.files as Array<{ matchKey: string; kind: string }>;
    claimObj.fingerprint = createHash("sha256")
      .update(
        JSON.stringify([
          claimObj.target.targetId,
          claimObj.target.executable,
          claimObj.target.executableArgs ?? [],
          claimObj.target.executableSha256 ?? null,
          claimObj.req.requestId,
          claimObj.req.handoffId,
          claimObj.req.turnId,
          claimObj.req.desktopSessionId,
          claimObj.req.cliSessionId,
          claimObj.req.title,
          normalizeDesignPath(String(claimObj.req.expectedCwd)).matchKey,
          claimObj.req.parentSessionId,
          claimObj.req.rootSessionId,
          claimObj.req.promptText,
          filesArr.map((f) => [f.matchKey, f.kind]),
        ]),
      )
      .digest("hex");
    writeFileSync(claimPrefix + ".json", JSON.stringify(claimObj));

    const svc3 = new BridgeService(lab.config);
    try {
      await assert.rejects(
        svc3.startExistingHandoff(baseRequest),
        (err: unknown) =>
          err instanceof Error &&
          err.message.includes("lacks full prompt-contract fields") &&
          err.message.includes(originalHandoffId),
      );
      const inspectedLegacy = svc3.inspectHandoff({ handoffId: originalHandoffId });
      assert.equal(inspectedLegacy.handoffId, originalHandoffId);
      const attachedLegacy = await svc3.attachHandoff({ handoffId: originalHandoffId, waitBudgetMs: 0 });
      assert.equal(attachedLegacy.handoffId, originalHandoffId);
      assert.equal(attachedLegacy.observed.claudeDesign!.turnId, originalTurnId);
      assert.equal(lab.readFakeState().sends.length, 1);
    } finally {
      await svc3.close();
    }
  } finally {
    lab.cleanup();
  }
});

test("Finding 2 (P1): indecision, question, and ack turns close with designStarted=false; positive Turkish decision sets designStarted=true with provenance and does not leak to next turn", async () => {
  const lab = createDesignLab();
  try {
    const svc = new BridgeService(lab.config);
    try {
      const runTurn = async (requestId: string, replyText: string) => {
        const started = await svc.startExistingHandoff({
          targetId: "claude-design",
          existingSession: {
            title: lab.chatA.title,
            sessionId: lab.chatA.desktopSessionId,
            cliSessionId: lab.chatA.cliSessionId,
            expectedCwd: lab.workspaceA,
          },
          designTask: { requestId, brief: `Turn check for ${requestId}`, files: [] },
          waitBudgetMs: 0,
        });
        const sends = lab.readFakeState().sends;
        const sent = sends[sends.length - 1]!;
        const { turnId, inputUuid } = lab.appendPeerTurnStart(lab.chatA, sent.msgId, sent.body);
        const closed = lab.appendAssistantClose(lab.chatA, inputUuid, turnId, replyText, true);
        const result = await svc.attachHandoff({ handoffId: started.handoffId, waitBudgetMs: 0 });
        return { result, turnId, ansUuid: closed.ansUuid };
      };

      // Negative cases: each closes cleanly with designStarted=false
      for (const [reqId, text] of [
        ["req-f2-indecision", "Karar: Panel için henüz karar vermedim."],
        ["req-f2-question", "Paneli sola mı taşısak?"],
        ["req-f2-ack", "Aldım, başlıyorum."],
      ] as const) {
        const { result } = await runTurn(reqId, text);
        assert.equal(result.lifecycleStatus, "settled");
        assert.equal(result.observed.claudeDesign?.milestones.turnClosed.observed, true);
        assert.equal(result.observed.claudeDesign?.milestones.designStarted.observed, false, `Expected false for "${text}"`);
      }

      // Positive control: concrete Turkish layout decision
      const pos = await runTurn("req-f2-positive", "Durum rozetini sağ üst köşeye taşıyorum.");
      assert.equal(pos.result.lifecycleStatus, "settled");
      assert.equal(pos.result.observed.claudeDesign?.milestones.turnClosed.observed, true);
      const ds = pos.result.observed.claudeDesign!.milestones.designStarted;
      assert.equal(ds.observed, true);
      assert.equal(ds.basis, "design_decision");
      assert.equal(ds.receiverCliSessionId, lab.chatA.cliSessionId);
      assert.equal(ds.receiverDesktopSessionId, lab.chatA.desktopSessionId);
      assert.equal(ds.turnId, pos.turnId);
      assert.equal(ds.rowUuid, pos.ansUuid);
      assert.match(ds.excerpt ?? "", /Durum rozetini sağ üst köşeye taşıyorum/);

      // Follow-up undecided turn MUST NOT inherit previous turn's positive designStarted!
      const afterPos = await runTurn("req-f2-after-positive", "Karar: Panel için henüz karar vermedim.");
      assert.equal(afterPos.result.lifecycleStatus, "settled");
      assert.equal(afterPos.result.observed.claudeDesign?.milestones.turnClosed.observed, true);
      assert.equal(afterPos.result.observed.claudeDesign?.milestones.designStarted.observed, false);
    } finally {
      await svc.close();
    }
  } finally {
    lab.cleanup();
  }
});

test("Finding 3 (P1): outside-workspace write, unrelated notes/status.txt, pre-existing draft, and failed Write stay false; declared output/hud-draft.svg Write and Edit produce first_output", async () => {
  const lab = createDesignLab();
  try {
    const outDir = join(lab.workspaceA, "output");
    const targetDraft = join(outDir, "hud-draft.svg");
    const unrelatedNote = join(lab.workspaceA, "notes", "status.txt");
    const outsideNote = join(lab.root, "outside-synthetic-note.txt");
    mkdirSync(outDir, { recursive: true });
    mkdirSync(join(lab.workspaceA, "notes"), { recursive: true });
    // Pre-existing draft on disk before any turn!
    writeFileSync(targetDraft, "<svg>pre-existing</svg>");

    const svc = new BridgeService(lab.config);
    try {
      const startWithOutput = async (requestId: string) =>
        svc.startExistingHandoff({
          targetId: "claude-design",
          existingSession: {
            title: lab.chatA.title,
            sessionId: lab.chatA.desktopSessionId,
            cliSessionId: lab.chatA.cliSessionId,
            expectedCwd: lab.workspaceA,
          },
          designTask: {
            requestId,
            brief: "Prepare HUD SVG draft in output/hud-draft.svg.",
            files: [],
            outputFiles: [targetDraft],
            outputDirectories: [outDir],
          },
          waitBudgetMs: 0,
        });

      // 3a. Outside workspace write -> false
      const sOutside = await startWithOutput("req-f3-outside");
      let sent = lab.readFakeState().sends.at(-1)!;
      let t = lab.appendPeerTurnStart(lab.chatA, sent.msgId, sent.body);
      let w = lab.appendTool(lab.chatA, t.inputUuid, t.turnId, "Write", {
        file_path: outsideNote,
        content: "outside note",
      });
      lab.appendAssistantClose(lab.chatA, w.resultUuid, t.turnId, "Notu yazdım.", true);
      const resOutside = await svc.attachHandoff({ handoffId: sOutside.handoffId, waitBudgetMs: 0 });
      assert.equal(resOutside.observed.claudeDesign?.milestones.designStarted.observed, false);
      assert.equal(resOutside.observed.claudeDesign?.milestones.designStarted.ignoredOutputs?.[0]?.reason, "outside_workspace");

      // 3b. Unrelated workspace write notes/status.txt -> false
      const sUnrelated = await startWithOutput("req-f3-notes");
      sent = lab.readFakeState().sends.at(-1)!;
      t = lab.appendPeerTurnStart(lab.chatA, sent.msgId, sent.body);
      w = lab.appendTool(lab.chatA, t.inputUuid, t.turnId, "Write", {
        file_path: unrelatedNote,
        content: "status note",
      });
      lab.appendAssistantClose(lab.chatA, w.resultUuid, t.turnId, "Karar: Panel için henüz karar vermedim.", true);
      const resUnrelated = await svc.attachHandoff({ handoffId: sUnrelated.handoffId, waitBudgetMs: 0 });
      assert.equal(resUnrelated.observed.claudeDesign?.milestones.designStarted.observed, false);
      assert.equal(resUnrelated.observed.claudeDesign?.milestones.designStarted.ignoredOutputs?.[0]?.reason, "not_task_output");

      // 3c. Pre-existing draft on disk without same-turn Write/Edit -> false
      const sPreexisting = await startWithOutput("req-f3-preexisting");
      sent = lab.readFakeState().sends.at(-1)!;
      t = lab.appendPeerTurnStart(lab.chatA, sent.msgId, sent.body);
      lab.appendAssistantClose(lab.chatA, t.inputUuid, t.turnId, "Aldım, dosyaya baktım.", true);
      const resPreexisting = await svc.attachHandoff({ handoffId: sPreexisting.handoffId, waitBudgetMs: 0 });
      assert.equal(resPreexisting.observed.claudeDesign?.milestones.designStarted.observed, false);

      // 3d. Failed Write to output/hud-draft.svg -> false
      const sFailed = await startWithOutput("req-f3-failed-write");
      sent = lab.readFakeState().sends.at(-1)!;
      t = lab.appendPeerTurnStart(lab.chatA, sent.msgId, sent.body);
      w = lab.appendTool(
        lab.chatA,
        t.inputUuid,
        t.turnId,
        "Write",
        { file_path: targetDraft, content: "<svg>fail</svg>" },
        { isError: true },
      );
      lab.appendAssistantClose(lab.chatA, w.resultUuid, t.turnId, "Yazma başarısız oldu.", true);
      const resFailed = await svc.attachHandoff({ handoffId: sFailed.handoffId, waitBudgetMs: 0 });
      assert.equal(resFailed.observed.claudeDesign?.milestones.designStarted.observed, false);
      assert.equal(resFailed.observed.claudeDesign?.milestones.designStarted.ignoredOutputs?.[0]?.reason, "failed_write");

      // 3e. Positive control (Write): same-turn successful Write to output/hud-draft.svg -> first_output!
      const sWrite = await startWithOutput("req-f3-good-write");
      sent = lab.readFakeState().sends.at(-1)!;
      t = lab.appendPeerTurnStart(lab.chatA, sent.msgId, sent.body);
      w = lab.appendTool(lab.chatA, t.inputUuid, t.turnId, "Write", {
        file_path: "output/hud-draft.svg",
        content: "<svg>draft v1</svg>",
      });
      lab.appendAssistantClose(lab.chatA, w.resultUuid, t.turnId, "Taslak oluşturuldu.", true);
      const resWrite = await svc.attachHandoff({ handoffId: sWrite.handoffId, waitBudgetMs: 0 });
      const dsWrite = resWrite.observed.claudeDesign!.milestones.designStarted;
      assert.equal(dsWrite.observed, true);
      assert.equal(dsWrite.basis, "first_output");
      assert.equal(dsWrite.toolName, "Write");
      assert.equal(dsWrite.toolUseId, w.toolUseId);
      assert.equal(dsWrite.rowUuid, w.callUuid);
      assert.equal(dsWrite.resultRowUuid, w.resultUuid);
      assert.equal(dsWrite.outputPath?.toLowerCase(), targetDraft.toLowerCase());

      // 3f. Positive control (Edit): same-turn successful Edit to output/hud-draft.svg -> first_output!
      const sEdit = await startWithOutput("req-f3-good-edit");
      sent = lab.readFakeState().sends.at(-1)!;
      t = lab.appendPeerTurnStart(lab.chatA, sent.msgId, sent.body);
      w = lab.appendTool(lab.chatA, t.inputUuid, t.turnId, "Edit", {
        file_path: targetDraft,
        old_string: "v1",
        new_string: "v2",
      });
      lab.appendAssistantClose(lab.chatA, w.resultUuid, t.turnId, "Taslak güncellendi.", true);
      const resEdit = await svc.attachHandoff({ handoffId: sEdit.handoffId, waitBudgetMs: 0 });
      const dsEdit = resEdit.observed.claudeDesign!.milestones.designStarted;
      assert.equal(dsEdit.observed, true);
      assert.equal(dsEdit.basis, "first_output");
      assert.equal(dsEdit.toolName, "Edit");
      assert.equal(dsEdit.toolUseId, w.toolUseId);
      assert.equal(dsEdit.rowUuid, w.callUuid);
      assert.equal(dsEdit.resultRowUuid, w.resultUuid);
      assert.equal(dsEdit.outputPath?.toLowerCase(), targetDraft.toLowerCase());
    } finally {
      await svc.close();
    }
  } finally {
    lab.cleanup();
  }
});

test("Finding 4 (P2): connection_failed and tls_cert_invalid report transport/TLS errors (never provider_reported_timeout), keep unproved delivery uncertain, and re-attach adds 0 sends across all 4 cases", async () => {
  // 4a. connection_failed after grant (unproved delivery) -> transport_error + uncertain delivery (NOT provider_reported_timeout)
  const connLab = createDesignLab();
  try {
    connLab.updateFakeState((s) => {
      s.senderBehavior = { postGrantProviderError: "connection_failed" };
    });
    let handoffId = "";
    const svc1 = new BridgeService(connLab.config);
    try {
      const res = await svc1.startExistingHandoff({
        targetId: "claude-design",
        existingSession: { title: connLab.chatA.title, expectedCwd: connLab.workspaceA },
        designTask: { requestId: "req-f4-conn", brief: "Connection failed post-grant", files: [] },
        waitBudgetMs: 0,
      });
      handoffId = res.handoffId;
      assert.equal(res.lifecycleStatus, "uncertain");
      const diag = res.observed.claudeDesign!.diagnosis;
      assert.equal(diag.category, "delivery_outcome_unknown");
      assert.notEqual(diag.category, "provider_reported_timeout");
      assert.equal(diag.senderTransport.status, "transport_error");
      assert.equal(diag.senderTransport.errorCode, "provider_connection");
      assert.equal(diag.deliveryOutcome.status, "uncertain");
      assert.equal(connLab.readFakeState().sends.length, 1);
    } finally {
      await svc1.close();
    }
    const svc2 = new BridgeService(connLab.config);
    try {
      const re = await svc2.attachHandoff({ handoffId, waitBudgetMs: 0 });
      assert.equal(re.lifecycleStatus, "uncertain");
      assert.equal(re.observed.claudeDesign!.diagnosis.senderTransport.status, "transport_error");
      assert.equal(re.observed.claudeDesign!.diagnosis.deliveryOutcome.status, "uncertain");
      assert.equal(connLab.readFakeState().sends.length, 1);
    } finally {
      await svc2.close();
    }
  } finally {
    connLab.cleanup();
  }

  // 4b. tls_cert_invalid (post-grant unproved AND pre-grant fenced) -> tls_error (NEVER provider_reported_timeout)
  const tlsLab = createDesignLab();
  try {
    tlsLab.updateFakeState((s) => {
      s.senderBehavior = { postGrantProviderError: "tls_cert_invalid" };
    });
    let tlsPostHandoffId = "";
    const svc1 = new BridgeService(tlsLab.config);
    try {
      const res = await svc1.startExistingHandoff({
        targetId: "claude-design",
        existingSession: { title: tlsLab.chatA.title, expectedCwd: tlsLab.workspaceA },
        designTask: { requestId: "req-f4-tls-post", brief: "TLS cert invalid post-grant", files: [] },
        waitBudgetMs: 0,
      });
      tlsPostHandoffId = res.handoffId;
      assert.equal(res.lifecycleStatus, "uncertain");
      const diag = res.observed.claudeDesign!.diagnosis;
      assert.equal(diag.category, "delivery_outcome_unknown");
      assert.notEqual(diag.category, "provider_reported_timeout");
      assert.equal(diag.senderTransport.status, "tls_error");
      assert.equal(diag.senderTransport.errorCode, "provider_tls_error");
      assert.equal(diag.deliveryOutcome.status, "uncertain");
      assert.equal(tlsLab.readFakeState().sends.length, 1);
    } finally {
      await svc1.close();
    }
    const svc2 = new BridgeService(tlsLab.config);
    try {
      const re = await svc2.attachHandoff({ handoffId: tlsPostHandoffId, waitBudgetMs: 0 });
      assert.equal(re.lifecycleStatus, "uncertain");
      assert.equal(re.observed.claudeDesign!.diagnosis.senderTransport.status, "tls_error");
      assert.equal(re.observed.claudeDesign!.diagnosis.deliveryOutcome.status, "uncertain");
      assert.equal(tlsLab.readFakeState().sends.length, 1);
    } finally {
      await svc2.close();
    }
  } finally {
    tlsLab.cleanup();
  }

  // 4b-pre. Pre-grant TLS error is fenced unsent with sender_transport_error (not timeout!)
  const preTlsLab = createDesignLab();
  try {
    preTlsLab.updateFakeState((s) => {
      s.senderBehavior = { preSendProviderError: "tls_cert_invalid" };
    });
    const svcPre = new BridgeService(preTlsLab.config);
    try {
      const preTls = await svcPre.startExistingHandoff({
        targetId: "claude-design",
        existingSession: { title: preTlsLab.chatA.title, expectedCwd: preTlsLab.workspaceA },
        designTask: { requestId: "req-f4-tls-pre", brief: "TLS cert invalid pre-grant", files: [] },
        waitBudgetMs: 0,
      });
      assert.equal(preTls.lifecycleStatus, "failed");
      assert.equal(preTls.observed.claudeDesign!.diagnosis.category, "sender_transport_error");
      assert.notEqual(preTls.observed.claudeDesign!.diagnosis.category, "provider_reported_timeout");
      assert.equal(preTls.observed.claudeDesign!.diagnosis.senderTransport.status, "tls_error");
      assert.equal(preTls.observed.claudeDesign!.diagnosis.deliveryOutcome.status, "confirmed_unsent");
      assert.equal(preTlsLab.readFakeState().sends.length, 0);
      await svcPre.attachHandoff({ handoffId: preTls.handoffId, waitBudgetMs: 0 });
      assert.equal(preTlsLab.readFakeState().sends.length, 0);
    } finally {
      await svcPre.close();
    }
  } finally {
    preTlsLab.cleanup();
  }

  // 4c. Explicit SendMessage provider delivery timeout -> ONLY case producing provider_reported_timeout!
  const toLab = createDesignLab();
  try {
    toLab.updateFakeState((s) => {
      s.senderBehavior = { timeoutSend: true };
    });
    let toHandoffId = "";
    const svc1 = new BridgeService(toLab.config);
    try {
      const res = await svc1.startExistingHandoff({
        targetId: "claude-design",
        existingSession: { title: toLab.chatA.title, expectedCwd: toLab.workspaceA },
        designTask: { requestId: "req-f4-send-timeout", brief: "Explicit SendMessage timeout", files: [] },
        waitBudgetMs: 0,
      });
      toHandoffId = res.handoffId;
      assert.equal(res.lifecycleStatus, "uncertain");
      const diag = res.observed.claudeDesign!.diagnosis;
      assert.equal(diag.category, "provider_reported_timeout");
      assert.equal(diag.senderTransport.status, "sender_timeout");
      assert.equal(diag.senderTransport.errorCode, "provider_send_timeout");
      assert.equal(diag.deliveryOutcome.status, "provider_reported_timeout");
      assert.equal(toLab.readFakeState().sends.length, 1);
    } finally {
      await svc1.close();
    }
    const svc2 = new BridgeService(toLab.config);
    try {
      const re = await svc2.attachHandoff({ handoffId: toHandoffId, waitBudgetMs: 0 });
      assert.equal(re.observed.claudeDesign!.diagnosis.category, "provider_reported_timeout");
      assert.equal(toLab.readFakeState().sends.length, 1);
    } finally {
      await svc2.close();
    }
  } finally {
    toLab.cleanup();
  }

  // 4d. Local observer waitBudgetMs expiry -> stays trackable, NOT provider_reported_timeout, re-attach adds 0 sends!
  const waitLab = createDesignLab();
  try {
    let waitHandoffId = "";
    const svc1 = new BridgeService(waitLab.config);
    try {
      const res = await svc1.startExistingHandoff({
        targetId: "claude-design",
        existingSession: { title: waitLab.chatA.title, expectedCwd: waitLab.workspaceA },
        designTask: { requestId: "req-f4-observer-wait", brief: "Observer wait budget expiry", files: [] },
        waitBudgetMs: 0,
      });
      waitHandoffId = res.handoffId;
      assert.equal(res.lifecycleStatus, "running");
      const diag = res.observed.claudeDesign!.diagnosis;
      assert.equal(diag.category, "awaiting_receiver_delivery");
      assert.equal(diag.senderTransport.status, "ok");
      assert.equal(diag.deliveryOutcome.status, "accepted_awaiting_receiver");
      assert.equal(diag.observerWaitExpired, true);
      assert.equal(diag.providerDroppedAssumed, false);
      assert.equal(waitLab.readFakeState().sends.length, 1);
    } finally {
      await svc1.close();
    }
    const svc2 = new BridgeService(waitLab.config);
    try {
      const re = await svc2.attachHandoff({ handoffId: waitHandoffId, waitBudgetMs: 0 });
      assert.equal(re.handoffId, waitHandoffId);
      assert.equal(re.lifecycleStatus, "running");
      assert.equal(re.observed.claudeDesign!.diagnosis.category, "awaiting_receiver_delivery");
      assert.equal(waitLab.readFakeState().sends.length, 1);
    } finally {
      await svc2.close();
    }
  } finally {
    waitLab.cleanup();
  }
});

test("Finding 5 (P2): explicit hold, explicit refuse, default mode mismatch, and unverified wait produce distinct outcomes with accurate Desktop guidance and recover held message on re-attach", async () => {
  const forbiddenDesktopPopupRe =
    /check for a held.*approval|approve only|click approve|approval button|waiting for approval|onay düğmesi|onay penceresinde onay/i;
  const forbiddenGlobalBroadenRe = /broaden global permissions to|set user settings.*accept|run \/config/i;

  const assertCommonGuidance = (
    res: HandoffResultEnvelopeV2,
    chat: { title: string; desktopSessionId: string; cliSessionId: string },
  ) => {
    const diag = res.observed.claudeDesign!.diagnosis;
    assert.equal(diag.targetChat.title, chat.title);
    assert.equal(diag.targetChat.desktopSessionId, chat.desktopSessionId);
    assert.equal(diag.targetChat.cliSessionId, chat.cliSessionId);
    assert.ok(diag.operatorAction, "Expected operatorAction guidance");
    assert.ok(diag.operatorAction!.includes(chat.title));
    assert.ok(diag.operatorAction!.includes(chat.cliSessionId));
    assert.ok(diag.operatorAction!.includes(res.handoffId));
    assert.ok(diag.reattachCommand.includes(res.handoffId));
    assert.doesNotMatch(diag.operatorAction!, forbiddenDesktopPopupRe);
    assert.doesNotMatch(diag.summary, forbiddenDesktopPopupRe);
    assert.doesNotMatch(diag.operatorAction!, forbiddenGlobalBroadenRe);
    assert.match(diag.operatorAction!, /Claude Desktop cannot|cannot display|cannot show/i);
  };

  // 5a. Explicit hold -> observed_permission_hold + later message appearance recovered cleanly with sends === 1
  const holdLab = createDesignLab({ chatAInboundPolicy: "hold" });
  try {
    let holdHandoffId = "";
    const svc1 = new BridgeService(holdLab.config);
    try {
      const res = await svc1.startExistingHandoff({
        targetId: "claude-design",
        existingSession: { title: holdLab.chatA.title, expectedCwd: holdLab.workspaceA },
        designTask: { requestId: "req-f5-hold", brief: "Explicit hold check", files: [] },
        waitBudgetMs: 0,
      });
      holdHandoffId = res.handoffId;
      assert.equal(res.lifecycleStatus, "running");
      const diag = res.observed.claudeDesign!.diagnosis;
      assert.equal(diag.category, "observed_permission_hold");
      assert.equal(diag.permissionAssessment.status, "explicit_hold");
      assert.equal(res.observed.claudeDesign!.milestones.designStarted.observed, false);
      assertCommonGuidance(res, holdLab.chatA);
    } finally {
      await svc1.close();
    }
    // Original held message later arrives in receiver turn after per-chat hold is released!
    const sent = holdLab.readFakeState().sends[0]!;
    const { turnId, inputUuid } = holdLab.appendPeerTurnStart(holdLab.chatA, sent.msgId, sent.body);
    holdLab.appendAssistantClose(holdLab.chatA, inputUuid, turnId, "Durum rozetini sağ üst köşeye taşıyorum.", true);
    const svc2 = new BridgeService(holdLab.config);
    try {
      const recovered = await svc2.attachHandoff({ handoffId: holdHandoffId, waitBudgetMs: 0 });
      assert.equal(recovered.lifecycleStatus, "settled");
      assert.equal(recovered.observed.claudeDesign!.diagnosis.category, "completed");
      assert.equal(recovered.observed.claudeDesign!.milestones.designStarted.observed, true);
      assert.equal(holdLab.readFakeState().sends.length, 1);
    } finally {
      await svc2.close();
    }
  } finally {
    holdLab.cleanup();
  }

  // 5b. Explicit refuse -> observed_permission_refuse (distinct from hold and mismatch!)
  const refuseLab = createDesignLab({ chatAInboundPolicy: "refuse" });
  try {
    const svc = new BridgeService(refuseLab.config);
    try {
      const res = await svc.startExistingHandoff({
        targetId: "claude-design",
        existingSession: { title: refuseLab.chatA.title, expectedCwd: refuseLab.workspaceA },
        designTask: { requestId: "req-f5-refuse", brief: "Explicit refuse check", files: [] },
        waitBudgetMs: 0,
      });
      const diag = res.observed.claudeDesign!.diagnosis;
      assert.equal(diag.category, "observed_permission_refuse");
      assert.equal(diag.permissionAssessment.status, "explicit_refuse");
      assert.equal(res.observed.claudeDesign!.milestones.designStarted.observed, false);
      assertCommonGuidance(res, refuseLab.chatA);
      assert.equal(refuseLab.readFakeState().sends.length, 1);
    } finally {
      await svc.close();
    }
  } finally {
    refuseLab.cleanup();
  }

  // 5c. Default mode-class mismatch (bypassPermissions vs prompting sender) -> observed_permission_mismatch + recovery
  const mismatchLab = createDesignLab({ chatAPermissionMode: "bypassPermissions" });
  try {
    let mismatchHandoffId = "";
    const svc1 = new BridgeService(mismatchLab.config);
    try {
      const res = await svc1.startExistingHandoff({
        targetId: "claude-design",
        existingSession: { title: mismatchLab.chatA.title, expectedCwd: mismatchLab.workspaceA },
        designTask: { requestId: "req-f5-mismatch", brief: "Default mode mismatch check", files: [] },
        waitBudgetMs: 0,
      });
      mismatchHandoffId = res.handoffId;
      const diag = res.observed.claudeDesign!.diagnosis;
      assert.equal(diag.category, "observed_permission_mismatch");
      assert.equal(diag.permissionAssessment.status, "default_mode_mismatch");
      assert.equal(res.observed.claudeDesign!.milestones.designStarted.observed, false);
      assertCommonGuidance(res, mismatchLab.chatA);
    } finally {
      await svc1.close();
    }
    const sent = mismatchLab.readFakeState().sends[0]!;
    const { turnId, inputUuid } = mismatchLab.appendPeerTurnStart(mismatchLab.chatA, sent.msgId, sent.body);
    mismatchLab.appendAssistantClose(mismatchLab.chatA, inputUuid, turnId, "Durum rozetini sağ üst köşeye taşıyorum.", true);
    const svc2 = new BridgeService(mismatchLab.config);
    try {
      const recovered = await svc2.attachHandoff({ handoffId: mismatchHandoffId, waitBudgetMs: 0 });
      assert.equal(recovered.lifecycleStatus, "settled");
      assert.equal(recovered.observed.claudeDesign!.milestones.designStarted.observed, true);
      assert.equal(mismatchLab.readFakeState().sends.length, 1);
    } finally {
      await svc2.close();
    }
  } finally {
    mismatchLab.cleanup();
  }

  // 5d. Unverified wait -> awaiting_receiver_delivery / possible_unconfirmed (NOT definite refusal or drop!)
  const unverifiedLab = createDesignLab();
  try {
    const svc = new BridgeService(unverifiedLab.config);
    try {
      const res = await svc.startExistingHandoff({
        targetId: "claude-design",
        existingSession: { title: unverifiedLab.chatA.title, expectedCwd: unverifiedLab.workspaceA },
        designTask: { requestId: "req-f5-unverified", brief: "Unverified wait check", files: [] },
        waitBudgetMs: 0,
      });
      const diag = res.observed.claudeDesign!.diagnosis;
      assert.equal(diag.category, "awaiting_receiver_delivery");
      assert.equal(diag.permissionAssessment.status, "possible_unconfirmed");
      assert.equal(diag.providerDroppedAssumed, false);
      assert.equal(diag.observerWaitExpired, true);
      assertCommonGuidance(res, unverifiedLab.chatA);
      assert.equal(unverifiedLab.readFakeState().sends.length, 1);
    } finally {
      await svc.close();
    }
  } finally {
    unverifiedLab.cleanup();
  }
});

test("Design Canvas (Yapılar -> Tasarım) end-to-end: activates bcd2878f container, diagnoses MCP approval pause, settles canvas_output on attach, and enforces requestId contract equality", async () => {
  const lab = createDesignLab({ chatAPermissionMode: "acceptEdits" });
  try {
    const briefFile = join(lab.workspaceA, "brief.md");
    writeFileSync(briefFile, "# Design Brief\nChoose shell architecture.\n");

    let handoffId = "";
    const svc1 = new BridgeService(lab.config);
    try {
      const started = await svc1.startExistingHandoff({
        targetId: "claude-design",
        existingSession: { title: lab.chatA.title, expectedCwd: lab.workspaceA },
        designTask: {
          requestId: "req-design-canvas-1",
          title: "Odak Sahnesi Kabuk Kararı",
          brief: "Read brief and publish canvas.",
          files: [{ path: briefFile, kind: "brief" }],
          designCanvas: true,
        },
        waitBudgetMs: 0,
      });
      handoffId = started.handoffId;
      assert.equal(lab.readFakeState().sends.length, 1);
      assert(
        lab.readFakeState().sends[0]!.body.includes(
          '"slug":"bcd2878f-a88d-4094-a616-8e39d8a5fd8a"',
        ),
      );
      assert.equal(started.observed.claudeDesign?.milestones.designCanvas?.requested, true);
      assert.equal(started.observed.claudeDesign?.milestones.designCanvas?.containerCreated, false);

      // Idempotent retry with identical designCanvas succeeds with 0 extra sends
      const idempotent = await svc1.startExistingHandoff({
        targetId: "claude-design",
        existingSession: { title: lab.chatA.title, expectedCwd: lab.workspaceA },
        designTask: {
          requestId: "req-design-canvas-1",
          title: "Odak Sahnesi Kabuk Kararı",
          brief: "Read brief and publish canvas.",
          files: [{ path: briefFile, kind: "brief" }],
          designCanvas: { enabled: true },
        },
        waitBudgetMs: 0,
      });
      assert.equal(idempotent.handoffId, handoffId);
      assert.equal(lab.readFakeState().sends.length, 1);
    } finally {
      await svc1.close();
    }

    // Reopen SQLite from a second service instance and verify contract conflicts on designCanvas mismatches (0 extra sends)
    const svc2 = new BridgeService(lab.config);
    try {
      await assert.rejects(
        () =>
          svc2.startExistingHandoff({
            targetId: "claude-design",
            existingSession: { title: lab.chatA.title, expectedCwd: lab.workspaceA },
            designTask: {
              requestId: "req-design-canvas-1",
              title: "Odak Sahnesi Kabuk Kararı",
              brief: "Read brief and publish canvas.",
              files: [{ path: briefFile, kind: "brief" }],
              designCanvas: false,
            },
            waitBudgetMs: 0,
          }),
        /INVALID_CONTRACT_CONFLICT|different designCanvas/i,
      );

      await assert.rejects(
        () =>
          svc2.startExistingHandoff({
            targetId: "claude-design",
            existingSession: { title: lab.chatA.title, expectedCwd: lab.workspaceA },
            designTask: {
              requestId: "req-design-canvas-1",
              title: "Odak Sahnesi Kabuk Kararı",
              brief: "Read brief and publish canvas.",
              files: [{ path: briefFile, kind: "brief" }],
              designCanvas: { enabled: true, title: "Different Canvas Title" },
            },
            waitBudgetMs: 0,
          }),
        /INVALID_CONTRACT_CONFLICT|different designCanvas/i,
      );
      assert.equal(lab.readFakeState().sends.length, 1);

      // Simulate receiver arriving at create_from_type MCP permission prompt (unmatched tool_use)
      const sent = lab.readFakeState().sends[0]!;
      const { turnId, inputUuid } = lab.appendPeerTurnStart(lab.chatA, sent.msgId, sent.body);
      const pendingCallUuid = randomUUID();
      appendFileSync(
        lab.chatA.transcriptFile,
        JSON.stringify({
          type: "assistant",
          sessionId: lab.chatA.cliSessionId,
          uuid: pendingCallUuid,
          parentUuid: inputUuid,
          turnPromptId: turnId,
          message: {
            id: "msg_pending_mcp",
            stop_reason: "tool_use",
            content: [
              {
                type: "tool_use",
                id: "toolu_mcp_create",
                name: "mcp__claude-artifacts__create_from_type",
                input: {
                  slug: "bcd2878f-a88d-4094-a616-8e39d8a5fd8a",
                  title: "Odak Sahnesi Kabuk Kararı",
                },
              },
            ],
          },
        }) + "\n",
      );

      const waitingObs = await svc2.attachHandoff({ handoffId, waitBudgetMs: 0 });
      assert.equal(waitingObs.lifecycleStatus, "running");
      assert(
        waitingObs.observed.claudeDesign?.missingEvidence.includes(
          "awaiting_desktop_mcp_tool_permission",
        ),
      );
      assert.match(
        waitingObs.observed.claudeDesign?.diagnosis.operatorAction ?? "",
        /mcp__claude-artifacts__create_from_type.*Always allow/i,
      );

      // User approves MCP prompt -> create_from_type result, Read brief, publish_files, and turn close
      const createResUuid = randomUUID();
      appendFileSync(
        lab.chatA.transcriptFile,
        JSON.stringify({
          type: "user",
          sessionId: lab.chatA.cliSessionId,
          uuid: createResUuid,
          parentUuid: pendingCallUuid,
          sourceToolAssistantUUID: pendingCallUuid,
          promptId: turnId,
          turnPromptId: turnId,
          message: {
            content: [
              {
                type: "tool_result",
                tool_use_id: "toolu_mcp_create",
                content: JSON.stringify({
                  slug: "art-uuid-1",
                  url: "https://claude.ai/artifact/TestCanvas1",
                  version: "v1",
                }),
              },
            ],
          },
        }) + "\n",
      );

      const readStep = lab.appendTool(
        lab.chatA,
        createResUuid,
        turnId,
        "Read",
        { file_path: briefFile },
        { resultContent: "# Design Brief" },
      );
      const pubStep = lab.appendTool(
        lab.chatA,
        readStep.resultUuid,
        turnId,
        "mcp__claude-artifacts__publish_files",
        {
          slug: "art-uuid-1",
          mode: "patch",
          files: [{ as: "project/Main.dc.html", path: join(lab.workspaceA, "Main.dc.html") }],
        },
        {
          resultContent: JSON.stringify({
            slug: "art-uuid-1",
            url: "https://claude.ai/artifact/TestCanvas1",
            version: "v2",
            own_file_count: 1,
          }),
        },
      );
      lab.appendAssistantClose(lab.chatA, pubStep.resultUuid, turnId, "Published canvas.", true);

      const settled = await svc2.attachHandoff({ handoffId, waitBudgetMs: 0 });
      assert.equal(settled.lifecycleStatus, "settled");
      assert.equal(settled.orchestratorDirective.action, "COMPLETE");
      assert.equal(settled.observed.claudeDesign?.milestones.filesOpened.verifiedCount, 1);
      assert.equal(settled.observed.claudeDesign?.milestones.designCanvas?.containerCreated, true);
      assert.equal(settled.observed.claudeDesign?.milestones.designCanvas?.filesPublished, true);
      assert.equal(
        settled.observed.claudeDesign?.milestones.designCanvas?.artifactUrl,
        "https://claude.ai/artifact/TestCanvas1",
      );
      assert.equal(settled.observed.claudeDesign?.milestones.designStarted.observed, true);
      assert.equal(settled.observed.claudeDesign?.milestones.designStarted.basis, "canvas_output");
      assert.equal(lab.readFakeState().sends.length, 1);
    } finally {
      await svc2.close();
    }
  } finally {
    lab.cleanup();
  }
});

test("claude desktop general profile settles COMPLETE on verified turn closure without design-intent gating", async () => {
  const lab = createDesignLab();
  try {
    const notesFile = join(lab.workspaceA, "architecture.md");
    writeFileSync(notesFile, "# Architecture notes\n", "utf8");
    const svc = new BridgeService(lab.config);
    try {
      // Rejects contradictory general profile + designCanvas
      await assert.rejects(
        svc.startExistingHandoff({
          targetId: "claude-design",
          existingSession: { title: lab.chatA.title },
          profile: "general",
          designCanvas: true,
          envelope: {
            schemaVersion: "0.2",
            requestId: "req-general-bad-canvas",
            workspaceId: lab.workspaceA,
            title: "Invalid general canvas combo",
            outcome: "Should reject designCanvas under general profile.",
            mode: "investigate",
            publisherOwner: "none",
            gitContext: { repoId: "example/repo", pinnedBaseCommitSha: "0".repeat(40) },
            requestedCapabilities: {
              allowCodeEdit: false,
              allowBranchPush: false,
              allowManagedPublishStage: false,
            },
            advisoryInstructions: [],
            priorEvidence: [],
            acceptanceCriteria: [],
          },
          waitBudgetMs: 0,
        }),
        /designCanvas requires profile "design"/i,
      );

      // Standard envelope without designTask/designCanvas defaults to profile="general"
      const started = await svc.startExistingHandoff({
        targetId: "claude-design",
        existingSession: { title: lab.chatA.title },
        envelope: {
          schemaVersion: "0.2",
          requestId: "req-general-1",
          workspaceId: lab.workspaceA,
          title: "Summarize startup timing",
          outcome: "Read architecture.md and report the two slowest startup stages.",
          mode: "investigate",
          publisherOwner: "none",
          gitContext: { repoId: "example/repo", pinnedBaseCommitSha: "0".repeat(40) },
          requestedCapabilities: {
            allowCodeEdit: false,
            allowBranchPush: false,
            allowManagedPublishStage: false,
          },
          advisoryInstructions: [],
          priorEvidence: [],
          acceptanceCriteria: ["Cite the file read."],
        },
        files: [notesFile],
        waitBudgetMs: 0,
      });

      const send = lab.readFakeState().sends[0]!;
      assert.match(send.body, /Existing Session Handoff/);
      assert.doesNotMatch(send.body, /Design Handoff Task|design-decision|Design Artifact Container/);

      // Conflicting profile on same requestId is rejected
      await assert.rejects(
        svc.startExistingHandoff({
          targetId: "claude-design",
          existingSession: { title: lab.chatA.title },
          profile: "design",
          envelope: {
            schemaVersion: "0.2",
            requestId: "req-general-1",
            workspaceId: lab.workspaceA,
            title: "Summarize startup timing",
            outcome: "Read architecture.md and report the two slowest startup stages.",
            mode: "investigate",
            publisherOwner: "none",
            gitContext: { repoId: "example/repo", pinnedBaseCommitSha: "0".repeat(40) },
            requestedCapabilities: {
              allowCodeEdit: false,
              allowBranchPush: false,
              allowManagedPublishStage: false,
            },
            advisoryInstructions: [],
            priorEvidence: [],
            acceptanceCriteria: ["Cite the file read."],
          },
          files: [notesFile],
          waitBudgetMs: 0,
        }),
        /profile "general", not "design"/i,
      );

      const { turnId, inputUuid } = lab.appendPeerTurnStart(lab.chatA, send.msgId, send.body);
      const readStep = lab.appendTool(
        lab.chatA,
        inputUuid,
        turnId,
        "Read",
        { file_path: notesFile },
        { resultContent: "# Architecture notes\n" },
      );
      // Reply contains zero UI/layout decision vocabulary — general profile still settles COMPLETE
      lab.appendAssistantClose(
        lab.chatA,
        readStep.resultUuid,
        turnId,
        "I read architecture.md. The two slowest stages are config bootstrap and plugin preloading.",
        true,
      );

      const settled = await svc.attachHandoff({ handoffId: started.handoffId, waitBudgetMs: 0 });
      assert.equal(settled.lifecycleStatus, "settled");
      assert.equal(settled.orchestratorDirective.action, "COMPLETE");
      assert.equal(settled.observed.claudeDesign?.milestones.filesOpened.verifiedCount, 1);
      assert.equal(settled.observed.claudeDesign?.milestones.designStarted.observed, false);
      assert.match(settled.rawReplyText ?? "", /config bootstrap/);
      assert.equal(lab.readFakeState().sends.length, 1);
    } finally {
      await svc.close();
    }
  } finally {
    lab.cleanup();
  }
});

test("claude desktop default-mode chat waiting on generic tool approval surfaces permission DeliveryDiagnosis", async () => {
  const lab = createDesignLab();
  try {
    const svc = new BridgeService(lab.config);
    try {
      const started = await svc.startExistingHandoff({
        targetId: "claude-design",
        existingSession: { title: lab.chatA.title },
        envelope: {
          schemaVersion: "0.2",
          requestId: "req-tool-approval-1",
          workspaceId: lab.workspaceA,
          title: "Inspect git status",
          outcome: "Inspect the workspace git status and report clean/dirty files.",
          mode: "investigate",
          publisherOwner: "none",
          gitContext: { repoId: "example/repo", pinnedBaseCommitSha: "0".repeat(40) },
          requestedCapabilities: {
            allowCodeEdit: false,
            allowBranchPush: false,
            allowManagedPublishStage: false,
          },
          advisoryInstructions: [],
          priorEvidence: [],
          acceptanceCriteria: ["Report git status."],
        },
        waitBudgetMs: 0,
      });

      const send = lab.readFakeState().sends[0]!;
      const { turnId, inputUuid } = lab.appendPeerTurnStart(lab.chatA, send.msgId, send.body);

      // Append an assistant tool_use for PowerShell WITHOUT a tool_result yet (simulating Desktop "Allow once" pause).
      const callUuid = randomUUID();
      const toolUseId = `toolu_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
      appendFileSync(
        lab.chatA.transcriptFile,
        JSON.stringify({
          type: "assistant",
          sessionId: lab.chatA.cliSessionId,
          uuid: callUuid,
          parentUuid: inputUuid,
          turnPromptId: turnId,
          message: {
            id: `msg_${randomUUID().slice(0, 8)}`,
            stop_reason: "tool_use",
            content: [
              {
                type: "tool_use",
                id: toolUseId,
                name: "PowerShell",
                input: { command: "git status" },
              },
            ],
          },
        }) + "\n",
      );

      const waiting = await svc.attachHandoff({ handoffId: started.handoffId, waitBudgetMs: 0 });
      assert.equal(waiting.lifecycleStatus, "running");
      assert.equal(waiting.observed.claudeDesign?.pendingToolApproval?.toolName, "PowerShell");
      assert.ok(
        waiting.observed.claudeDesign?.missingEvidence.includes("awaiting_desktop_tool_permission:PowerShell"),
      );
      assert.equal(waiting.observed.deliveryDiagnosis?.phase, "post_send");
      assert.equal(waiting.observed.deliveryDiagnosis?.sent, "yes");
      assert.equal(waiting.observed.deliveryDiagnosis?.category, "permission");
      assert.equal(waiting.observed.deliveryDiagnosis?.retrySafe, false);
      assert.match(waiting.observed.deliveryDiagnosis?.remediation ?? "", /PowerShell/);
    } finally {
      await svc.close();
    }
  } finally {
    lab.cleanup();
  }
});

test("claude desktop preflight reports live/dormant state, permissionMode, inboundPolicy, and zero-touch Design Canvas readiness", async () => {
  // 1. Live idle default-mode tabs -> targetHealthy: true, but zeroTouchDesignCanvasReadyCount: 0 with Bypass guidance
  const defaultLab = createDesignLab({ chatAPermissionMode: "acceptEdits" });
  try {
    const svc = new BridgeService(defaultLab.config);
    try {
      const pf = await svc.preflight({ targetId: "claude-design" });
      assert.equal(pf.targetHealthy, true);
      assert.equal(pf.authReady, true);
      assert.equal(pf.desktopReadiness?.allowlistedCount, 2);
      assert.equal(pf.desktopReadiness?.liveIdleCount, 2);
      assert.equal(pf.desktopReadiness?.sendReadyCount, 2);
      assert.equal(pf.desktopReadiness?.zeroTouchDesignCanvasReadyCount, 0);
      const chatA = pf.desktopReadiness?.sessions.find((s) => s.sessionId === defaultLab.chatA.desktopSessionId);
      assert.equal(chatA?.permissionMode, "acceptEdits");
      assert.equal(chatA?.zeroTouchDesignCanvasReady, false);
      assert.match(pf.remediation ?? "", /Bypass permissions/i);
    } finally {
      await svc.close();
    }
  } finally {
    defaultLab.cleanup();
  }

  // 2. Live idle bypassPermissions tab -> zeroTouchDesignCanvasReadyCount: 1 and no remediation
  const bypassLab = createDesignLab({ chatAPermissionMode: "bypassPermissions" });
  try {
    const svc = new BridgeService(bypassLab.config);
    try {
      const pf = await svc.preflight({ targetId: "claude-design" });
      assert.equal(pf.targetHealthy, true);
      assert.equal(pf.desktopReadiness?.zeroTouchDesignCanvasReadyCount, 1);
      const chatA = pf.desktopReadiness?.sessions.find((s) => s.sessionId === bypassLab.chatA.desktopSessionId);
      assert.equal(chatA?.permissionMode, "bypassPermissions");
      assert.equal(chatA?.zeroTouchDesignCanvasReady, true);
      assert.equal(pf.remediation, undefined);
    } finally {
      await svc.close();
    }
  } finally {
    bypassLab.cleanup();
  }

  // 3. Live idle bypassPermissions tab with inboundPolicy: "hold" -> NOT zero-touch ready
  const holdLab = createDesignLab({ chatAPermissionMode: "bypassPermissions", chatAInboundPolicy: "hold" });
  try {
    const svc = new BridgeService(holdLab.config);
    try {
      const pf = await svc.preflight({ targetId: "claude-design" });
      assert.equal(pf.targetHealthy, true);
      assert.equal(pf.desktopReadiness?.zeroTouchDesignCanvasReadyCount, 0);
      const chatA = pf.desktopReadiness?.sessions.find((s) => s.sessionId === holdLab.chatA.desktopSessionId);
      assert.equal(chatA?.inboundPolicy, "hold");
      assert.equal(chatA?.zeroTouchDesignCanvasReady, false);
      assert.match(pf.remediation ?? "", /inboundPolicy=hold/);
    } finally {
      await svc.close();
    }
  } finally {
    holdLab.cleanup();
  }

  // 4. All allowlisted tabs offline/dormant (no live claude agents peer) -> targetHealthy: false + wake-up remediation
  const dormantLab = createDesignLab({ chatAPermissionMode: "bypassPermissions" });
  try {
    const state = dormantLab.readFakeState();
    state.agents = [];
    writeFileSync(dormantLab.stateFile, JSON.stringify(state, null, 2));

    const svc = new BridgeService(dormantLab.config);
    try {
      const pf = await svc.preflight({ targetId: "claude-design" });
      assert.equal(pf.targetHealthy, false);
      assert.equal(pf.authReady, false);
      assert.equal(pf.desktopReadiness?.allowlistedCount, 2);
      assert.equal(pf.desktopReadiness?.liveIdleCount, 0);
      assert.equal(pf.desktopReadiness?.sendReadyCount, 0);
      assert.equal(pf.desktopReadiness?.zeroTouchDesignCanvasReadyCount, 0);
      assert.match(pf.remediation ?? "", /offline\/dormant|wake-up turn/i);
    } finally {
      await svc.close();
    }
  } finally {
    dormantLab.cleanup();
  }
});

test("Desktop reattach recovers a verified peer after an unreadable transcript without resending", async () => {
  const lab = createDesignLab();
  let svc = new BridgeService(lab.config);
  try {
    const started = await svc.startExistingHandoff({
      targetId: "claude-design",
      existingSession: { title: lab.chatA.title, expectedCwd: lab.workspaceA },
      designTask: { requestId: "recover-observation", brief: "Review the layout", files: [] },
      waitBudgetMs: 0,
    });
    const sent = lab.readFakeState().sends[0]!;
    const ids = { handoffId: started.handoffId, expectedTurnId: started.turnId, waitBudgetMs: 0 };
    const file = lab.chatA.transcriptFile;
    const peer = lab.appendPeerTurnStart(lab.chatA, sent.msgId, sent.body);
    const good = readFileSync(file);
    appendFileSync(file, "malformed row\n");
    assert.equal((await svc.attachHandoff(ids)).lifecycleStatus, "uncertain");
    await svc.close();
    svc = new BridgeService(lab.config);
    writeFileSync(file, good.subarray(0, good.length - 1));
    assert.equal((await svc.attachHandoff(ids)).lifecycleStatus, "uncertain", "partial row and receipt alone cannot recover");
    writeFileSync(file, good);
    const active = await svc.attachHandoff(ids);
    assert.equal(active.lifecycleStatus, "running");
    assert.equal(active.dispatchState, "dispatched");
    assert.equal(active.observed.claudeDesign?.milestones.requestVisibleInReceiver.inputRowUuid, peer.inputUuid);
    lab.appendAssistantClose(lab.chatA, peer.inputUuid, peer.turnId, "Review complete");
    assert.equal((await svc.attachHandoff(ids)).lifecycleStatus, "settled");
    assert.equal(lab.readFakeState().sends.length, 1);
  } finally {
    await svc.close();
    lab.cleanup();
  }
});
