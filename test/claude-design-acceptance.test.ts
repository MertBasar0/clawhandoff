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
      const started = await svc.startExistingHandoff({
        targetId: "claude-design",
        existingSession: { title: outputLab.chatA.title, expectedCwd: outputLab.workspaceA },
        designTask: { requestId: "req-first-output", brief: "Draft first HUD proposal file", files: [] },
        waitBudgetMs: 0,
      });
      const sent = outputLab.readFakeState().sends[0]!;
      const { turnId, inputUuid } = outputLab.appendPeerTurnStart(outputLab.chatA, sent.msgId, sent.body);

      // Step 1: Only ack so far while turn is open
      const step1 = outputLab.appendAssistantClose(outputLab.chatA, inputUuid, turnId, "Aldım, bakıyorum.", false);
      const mid1 = await svc.attachHandoff({ handoffId: started.handoffId, waitBudgetMs: 0 });
      assert.equal(mid1.lifecycleStatus, "running");
      assert.equal(mid1.observed.claudeDesign?.milestones.requestVisibleInReceiver.observed, true);
      assert.equal(mid1.observed.claudeDesign?.milestones.designStarted.observed, false);
      assert.equal(mid1.observed.claudeDesign?.milestones.turnClosed.observed, false);

      // Step 2: Same-turn successful Write produces first concrete output while turn is STILL OPEN!
      const outPath = join(outputLab.workspaceA, "hud-proposal-v1.html");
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
      assert.equal(diag.permissionAssessment.status, "observed_mismatch");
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
      assert.equal(res.observed.claudeDesign?.diagnosis.category, "observed_permission_mismatch");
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

    const [p1, p2] = await Promise.all([invoke(), invoke()]);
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
