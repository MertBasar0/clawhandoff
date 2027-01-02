import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { BackgroundObservation } from "../src/background-observation.js";
import {
  BridgeError,
  BridgeService,
  decodeWorkspaceFileUri,
  installAntigravityCompanionPlugin,
  type AntigravityDesktopTargetConfig,
  type BridgeConfig,
} from "../src/index.js";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SIDECAR_WORKER_URL = pathToFileURL(
  join(REPO_ROOT, "plugins", "clawhandoff-antigravity", "sidecars", "bridge", "worker.mjs"),
).href;

interface SidecarWorkerModule {
  processSpoolOnce: (opts: {
    dataDir: string;
    sidecarId?: string;
    env?: NodeJS.ProcessEnv;
    nowFn?: () => number;
  }) => number;
  resolveAgentApiInvoker: (
    env?: NodeJS.ProcessEnv,
    platform?: NodeJS.Platform,
  ) => { executable: string; prefixArgs: string[]; source: string } | null;
  startSidecarDaemon: (opts: {
    dataDir: string;
    sidecarId?: string;
    env?: NodeJS.ProcessEnv;
    heartbeatIntervalMs?: number;
    pollIntervalMs?: number;
  }) => { stop: () => void; drain: () => void; refreshHeartbeat: () => void };
  writeSidecarHeartbeat: (opts: {
    dataDir: string;
    sidecarId?: string;
    startedAtMs: number;
    nowMs?: number;
    invoker: unknown;
  }) => unknown;
}

interface FakeAntigravityEnv {
  rootDir: string;
  appDir: string;
  sidecarDataDir: string;
  workspaceDir: string;
  summariesDbPath: string;
  upsertConversation: (row: {
    conversationId: string;
    title: string;
    stepCount: number;
    workspaceUri?: string;
    status?: string;
    projectId?: string;
    parentConversationId?: string;
    nestingDepth?: number;
    notFullyIdle?: number;
    killed?: number;
  }) => void;
  appendTranscriptRow: (conversationId: string, row: Record<string, unknown>) => void;
  writeMailboxMessage: (params: {
    conversationId: string;
    messageId: string;
    prompt: string;
    sidecarId?: string;
    undelivered: boolean;
    read: boolean;
    timestamp?: string;
  }) => void;
  markMailboxRead: (conversationId: string, messageId: string) => void;
  writeExecutorErrorStep: (conversationId: string, stepIndex: number, errorMessage: string) => void;
  cleanup: () => void;
}

function createFakeAntigravityEnv(): FakeAntigravityEnv {
  const rootDir = mkdtempSync(join(tmpdir(), "clawhandoff-agy-test-"));
  const appDir = join(rootDir, "antigravity");
  const sidecarDataDir = join(appDir, "sidecar_data", "clawhandoff-antigravity", "bridge", "data");
  const workspaceDir = join(rootDir, "workspace");
  mkdirSync(appDir, { recursive: true });
  mkdirSync(sidecarDataDir, { recursive: true });
  mkdirSync(workspaceDir, { recursive: true });

  const summariesDbPath = join(appDir, "conversation_summaries.db");
  const db = new DatabaseSync(summariesDbPath);
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      preview TEXT NOT NULL DEFAULT '',
      step_count INTEGER NOT NULL DEFAULT 0,
      last_modified_time DATETIME NOT NULL,
      workspace_uris TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT '',
      project_id TEXT NOT NULL DEFAULT '',
      agent_name TEXT NOT NULL DEFAULT '',
      parent_conversation_id TEXT NOT NULL DEFAULT '',
      nesting_depth INTEGER NOT NULL DEFAULT 0,
      not_fully_idle NUMERIC NOT NULL DEFAULT 0,
      killed NUMERIC NOT NULL DEFAULT 0,
      last_user_input_time DATETIME NOT NULL,
      last_user_input_step_index INTEGER NOT NULL DEFAULT -1,
      app_data_dir TEXT NOT NULL DEFAULT '',
      raw_summary BLOB,
      group_id TEXT NOT NULL DEFAULT ''
    );
  `);
  db.close();

  const workspaceUri = pathToFileURL(workspaceDir).href;

  const upsertConversation: FakeAntigravityEnv["upsertConversation"] = (row) => {
    const conn = new DatabaseSync(summariesDbPath);
    try {
      const nowIso = new Date().toISOString();
      conn
        .prepare(
          `INSERT INTO conversation_summaries (
            conversation_id, title, step_count, last_modified_time, workspace_uris,
            status, project_id, parent_conversation_id, nesting_depth, not_fully_idle, killed, last_user_input_time
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(conversation_id) DO UPDATE SET
            title = excluded.title,
            step_count = excluded.step_count,
            last_modified_time = excluded.last_modified_time,
            workspace_uris = excluded.workspace_uris,
            status = excluded.status,
            project_id = excluded.project_id,
            parent_conversation_id = excluded.parent_conversation_id,
            nesting_depth = excluded.nesting_depth,
            not_fully_idle = excluded.not_fully_idle,
            killed = excluded.killed`,
        )
        .run(
          row.conversationId,
          row.title,
          row.stepCount,
          nowIso,
          JSON.stringify([row.workspaceUri ?? workspaceUri]),
          row.status ?? "CASCADE_RUN_STATUS_IDLE",
          row.projectId ?? "11111111-2222-4333-8444-555555555555",
          row.parentConversationId ?? "",
          row.nestingDepth ?? 0,
          row.notFullyIdle ?? 0,
          row.killed ?? 0,
          nowIso,
        );
    } finally {
      conn.close();
    }

    const logsDir = join(appDir, "brain", row.conversationId, ".system_generated", "logs");
    mkdirSync(logsDir, { recursive: true });
    const fullLog = join(logsDir, "transcript_full.jsonl");
    if (!existsSync(fullLog)) {
      writeFileSync(fullLog, "", "utf8");
    }
  };

  const appendTranscriptRow: FakeAntigravityEnv["appendTranscriptRow"] = (conversationId, row) => {
    const logsDir = join(appDir, "brain", conversationId, ".system_generated", "logs");
    mkdirSync(logsDir, { recursive: true });
    const fullLog = join(logsDir, "transcript_full.jsonl");
    appendFileSync(fullLog, JSON.stringify(row) + "\n", "utf8");
  };

  const writeMailboxMessage: FakeAntigravityEnv["writeMailboxMessage"] = (params) => {
    const msgDir = join(appDir, "brain", params.conversationId, ".system_generated", "messages");
    const undeliveredDir = join(msgDir, "undelivered");
    mkdirSync(undeliveredDir, { recursive: true });
    const ts = params.timestamp ?? new Date().toISOString();
    writeFileSync(
      join(msgDir, `${params.messageId}.json`),
      JSON.stringify({
        id: params.messageId,
        recipient: params.conversationId,
        sender: "system",
        priority: "MESSAGE_PRIORITY_HIGH",
        timestamp: ts,
        content: params.prompt,
        sourceMetadata: {
          sidecar: {
            sidecarId: params.sidecarId ?? "clawhandoff-antigravity/bridge",
          },
        },
      }) + "\n",
      "utf8",
    );
    const markerPath = join(undeliveredDir, params.messageId);
    if (params.undelivered) {
      writeFileSync(markerPath, "", "utf8");
    } else if (existsSync(markerPath)) {
      unlinkSync(markerPath);
    }
    const readPath = join(msgDir, "read.json");
    const existingRead = existsSync(readPath)
      ? (JSON.parse(readFileSync(readPath, "utf8")) as Record<string, boolean>)
      : {};
    if (params.read) {
      existingRead[params.messageId] = true;
    }
    writeFileSync(readPath, JSON.stringify(existingRead) + "\n", "utf8");
  };

  const markMailboxRead: FakeAntigravityEnv["markMailboxRead"] = (conversationId, messageId) => {
    const msgDir = join(appDir, "brain", conversationId, ".system_generated", "messages");
    const markerPath = join(msgDir, "undelivered", messageId);
    if (existsSync(markerPath)) unlinkSync(markerPath);
    const readPath = join(msgDir, "read.json");
    const existingRead = existsSync(readPath)
      ? (JSON.parse(readFileSync(readPath, "utf8")) as Record<string, boolean>)
      : {};
    existingRead[messageId] = true;
    writeFileSync(readPath, JSON.stringify(existingRead) + "\n", "utf8");
  };

  const writeExecutorErrorStep: FakeAntigravityEnv["writeExecutorErrorStep"] = (
    conversationId,
    stepIndex,
    errorMessage,
  ) => {
    const convDir = join(appDir, "conversations");
    mkdirSync(convDir, { recursive: true });
    const convDb = new DatabaseSync(join(convDir, `${conversationId}.db`));
    try {
      convDb.exec(`
        CREATE TABLE IF NOT EXISTS steps (
          idx INTEGER PRIMARY KEY,
          status INTEGER NOT NULL,
          step_payload BLOB NOT NULL
        );
      `);
      convDb
        .prepare("INSERT OR REPLACE INTO steps (idx, status, step_payload) VALUES (?, 3, ?)")
        .run(stepIndex, Buffer.from(errorMessage, "utf8"));
    } finally {
      convDb.close();
    }
  };

  return {
    rootDir,
    appDir,
    sidecarDataDir,
    workspaceDir,
    summariesDbPath,
    upsertConversation,
    appendTranscriptRow,
    writeMailboxMessage,
    markMailboxRead,
    writeExecutorErrorStep,
    cleanup: () => {
      rmSync(rootDir, { recursive: true, force: true });
    },
  };
}

describe("Antigravity Desktop companion plugin & background handoff transport", () => {
  it("installs the companion plugin cleanly and decodes Windows/WSL file URIs", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "clawhandoff-agy-install-"));
    try {
      const installed = installAntigravityCompanionPlugin({
        sourcePluginDir: join(REPO_ROOT, "plugins", "clawhandoff-antigravity"),
        targetPluginsDir: tempDir,
      });
      assert.equal(installed.pluginName, "clawhandoff-antigravity");
      assert.equal(installed.customizationUrl, "customization://clawhandoff-antigravity");
      assert.equal(existsSync(join(installed.pluginDir, "plugin.json")), true);
      assert.equal(
        existsSync(join(installed.pluginDir, "sidecars", "bridge", "sidecar.json")),
        true,
      );
      assert.equal(
        existsSync(join(installed.pluginDir, "sidecars", "bridge", "worker.mjs")),
        true,
      );

      const decodedWin = decodeWorkspaceFileUri("file:///e%3A/clawhandoff");
      assert.ok(decodedWin.length >= 1);
      assert.ok(
        decodedWin.some(
          (p) => p.toLowerCase().includes("clawhandoff"),
        ),
      );
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("parses Windows agentapi.bat to shell-free executable and refuses replay after worker crash", async () => {
    const workerMod = (await import(SIDECAR_WORKER_URL)) as SidecarWorkerModule;
    const tempDir = mkdtempSync(join(tmpdir(), "clawhandoff-agy-worker-"));
    try {
      const fakeBinDir = join(tempDir, "bin");
      const fakeLsDir = join(tempDir, "ls");
      const dataDir = join(tempDir, "data");
      mkdirSync(fakeBinDir, { recursive: true });
      mkdirSync(fakeLsDir, { recursive: true });
      mkdirSync(dataDir, { recursive: true });

      const fakeLsExe = join(fakeLsDir, "language_server.exe");
      writeFileSync(fakeLsExe, "MZ-placeholder", "utf8");
      writeFileSync(
        join(fakeBinDir, "agentapi.bat"),
        `@echo off\r\n"${fakeLsExe}" agentapi %*\r\n`,
        "utf8",
      );

      const resolved = workerMod.resolveAgentApiInvoker({ PATH: fakeBinDir }, "win32");
      assert.ok(resolved);
      assert.equal(resolved.executable, fakeLsExe);
      assert.deepEqual(resolved.prefixArgs, ["agentapi"]);

      // Simulate worker crash after claiming a dispatch: claim exists without result.
      const convId = "b3780f47-7185-4306-8e3d-b20d54a0b953";
      const dispatchId = "ag_crash_test_12345";
      const prompt = "Line 1 & | %PATH% \"quoted\"\nLine 2";
      const { createHash } = await import("node:crypto");
      const promptSha256 = createHash("sha256").update(prompt, "utf8").digest("hex");

      mkdirSync(join(dataDir, "requests"), { recursive: true });
      mkdirSync(join(dataDir, "claims"), { recursive: true });
      mkdirSync(join(dataDir, "results"), { recursive: true });

      writeFileSync(
        join(dataDir, "requests", `${dispatchId}.json`),
        JSON.stringify({
          schemaVersion: 1,
          dispatchId,
          conversationId: convId,
          prompt,
          promptSha256,
          issuedAtMs: Date.now() - 1_000,
          expiresAtMs: Date.now() + 30_000,
        }),
        "utf8",
      );
      writeFileSync(
        join(dataDir, "claims", `${dispatchId}.json`),
        JSON.stringify({ dispatchId, conversationId: convId, claimedAtMs: Date.now() - 500 }),
        "utf8",
      );

      const processed = workerMod.processSpoolOnce({ dataDir, env: { PATH: fakeBinDir } });
      assert.equal(processed, 1);
      const res = JSON.parse(
        readFileSync(join(dataDir, "results", `${dispatchId}.json`), "utf8"),
      ) as { status: string };
      assert.equal(res.status, "uncertain_after_claim");
      assert.equal(existsSync(join(dataDir, "requests", `${dispatchId}.json`)), false);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("enforces allowlists, pre-existing undelivered guards, multi-step tool turns, and multi-turn continue",
    () => exerciseMultiturn(false));
  it("binds independent foreground evidence to each Antigravity turn, keeping delivery separate from focus",
    () => exerciseMultiturn(true));

  async function exerciseMultiturn(observeForeground: boolean) {
    const workerMod = (await import(SIDECAR_WORKER_URL)) as SidecarWorkerModule;
    const env = createFakeAntigravityEnv();
    let daemon: ReturnType<SidecarWorkerModule["startSidecarDaemon"]> | undefined;
    let service: BridgeService | undefined;

    try {
      const allowedIdleId = "11111111-1111-4111-8111-111111111111";
      const allowedWedgedId = "22222222-2222-4222-8222-222222222222";
      const unallowedId = "33333333-3333-4333-8333-333333333333";

      env.upsertConversation({
        conversationId: allowedIdleId,
        title: "Coordinator Main",
        stepCount: 1,
      });
      env.appendTranscriptRow(allowedIdleId, {
        step_index: 0,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: new Date().toISOString(),
        content: "Ready.",
      });

      env.upsertConversation({
        conversationId: allowedWedgedId,
        title: "Wedged Chat",
        stepCount: 1,
      });
      env.appendTranscriptRow(allowedWedgedId, {
        step_index: 0,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: new Date().toISOString(),
        content: "Prior reply.",
      });
      env.writeMailboxMessage({
        conversationId: allowedWedgedId,
        messageId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        prompt: "Old stuck prompt",
        undelivered: true,
        read: false,
      });

      env.upsertConversation({
        conversationId: unallowedId,
        title: "Private Unlisted Chat",
        stepCount: 2,
      });

      // Fake agentapi script invoked by worker.mjs with shell:false:
      // wakes allowedIdleId across a multi-step tool-using turn and writes a structured reply!
      const fakeAgentApiScript = join(env.rootDir, "fake-agentapi.mjs");
      writeFileSync(
        fakeAgentApiScript,
        [
          'import { appendFileSync, mkdirSync, readFileSync, writeFileSync, unlinkSync, existsSync } from "node:fs";',
          'import { join } from "node:path";',
          'import { randomUUID } from "node:crypto";',
          'import { DatabaseSync } from "node:sqlite";',
          "const [subcmd, convId, prompt] = process.argv.slice(2);",
          'if (subcmd !== "send-message") process.exit(2);',
          `const appDir = ${JSON.stringify(env.appDir)};`,
          "const msgId = randomUUID();",
          "const nowIso = new Date().toISOString();",
          'const msgDir = join(appDir, "brain", convId, ".system_generated", "messages");',
          'mkdirSync(join(msgDir, "undelivered"), { recursive: true });',
          "writeFileSync(join(msgDir, `${msgId}.json`), JSON.stringify({",
          "  id: msgId, recipient: convId, sender: 'system', priority: 'MESSAGE_PRIORITY_HIGH',",
          "  timestamp: nowIso, content: prompt,",
          "  sourceMetadata: { sidecar: { sidecarId: 'clawhandoff-antigravity/bridge' } }",
          "}) + '\\n');",
          "// Mark message read and append multi-step tool turn + final PLANNER_RESPONSE.",
          "const readPath = join(msgDir, 'read.json');",
          "const readMap = existsSync(readPath) ? JSON.parse(readFileSync(readPath, 'utf8')) : {};",
          "readMap[msgId] = true;",
          "writeFileSync(readPath, JSON.stringify(readMap) + '\\n');",
          "const db = new DatabaseSync(join(appDir, 'conversation_summaries.db'));",
          "const row = db.prepare('SELECT step_count FROM conversation_summaries WHERE conversation_id = ?').get(convId);",
          "const baseStep = Number(row.step_count);",
          "const fullLog = join(appDir, 'brain', convId, '.system_generated', 'logs', 'transcript_full.jsonl');",
          "const isFollowup = prompt.includes('Turn 2');",
          "const disp = isFollowup ? 'completed' : 'needs_evidence';",
          "const summary = isFollowup ? 'Verified counter-evidence in Turn 2.' : 'Need local proof on Turn 1.';",
          "const blockers = isFollowup ? [] : ['Confirm schema invariant locally.'];",
          "const replyBody = `Analysis done.\\n\\n\\`\\`\\`handoff-result\\n${JSON.stringify({ disposition: disp, summaryDelta: summary, blockers, claimedChecks: [] }, null, 2)}\\n\\`\\`\\``;",
          "const rows = [",
          "  { step_index: baseStep, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: nowIso,",
          "    content: `The following is a <SYSTEM_MESSAGE> not actually sent by the user.\\n\\n<SYSTEM_MESSAGE>\\n[Message] timestamp=${nowIso} sender=system priority=MESSAGE_PRIORITY_HIGH content=${prompt}\\n</SYSTEM_MESSAGE>` },",
          "  { step_index: baseStep + 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: nowIso, model: 'gemini-4-neon-high', tool_calls: [{ id: 'call_1', name: 'read_file' }] },",
          "  { step_index: baseStep + 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: nowIso, content: 'file contents' },",
          "  { step_index: baseStep + 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: nowIso, model: 'gemini-4-neon-high', content: replyBody }",
          "];",
          "for (const r of rows) appendFileSync(fullLog, JSON.stringify(r) + '\\n');",
          "db.prepare('UPDATE conversation_summaries SET step_count = ?, status = ?, not_fully_idle = 0 WHERE conversation_id = ?').run(baseStep + 4, 'CASCADE_RUN_STATUS_IDLE', convId);",
          "db.close();",
        ].join("\n"),
        "utf8",
      );

      daemon = workerMod.startSidecarDaemon({
        dataDir: env.sidecarDataDir,
        env: {
          ...process.env,
          CLAWHANDOFF_AGENTAPI_EXECUTABLE: process.execPath,
          CLAWHANDOFF_AGENTAPI_PREFIX_ARGS: JSON.stringify([fakeAgentApiScript]),
        },
        heartbeatIntervalMs: 2_000,
        pollIntervalMs: 40,
      });

      const target: AntigravityDesktopTargetConfig = {
        transport: "antigravity-desktop",
        targetId: "agy-desktop",
        ...(observeForeground ? { observeForeground: true } : {}),
        allowedConversationIds: [allowedIdleId, allowedWedgedId],
        antigravityDir: env.appDir,
        sidecarDataDir: env.sidecarDataDir,
        allowedWorkspaces: [env.workspaceDir],
        wakeGraceMs: 600,
      };
      const bridgeConfig: BridgeConfig = {
        dataDir: join(env.rootDir, "bridge-data"),
        targets: { "agy-desktop": target },
      };
      // Only the observer is substituted. Each send still travels through the sidecar
      // spool, fake agentapi, mailbox and the real transcript reader.
      const active = new Map<string, { binding: string; runId: string; startedAt: number }>();
      const closed: string[] = [];
      const foregroundObserver: Pick<BackgroundObservation, "begin" | "finish"> = {
        async begin(_root, id, binding, alreadyStarted) {
          assert.equal(alreadyStarted, false);
          assert.equal(active.has(id), false);
          assert.match(id, /^[0-9a-f-]{36}$/);
          assert.match(binding, /^[0-9a-f]{64}$/);
          const runId = randomUUID();
          const startedAt = Date.now() - 500;
          active.set(id, { binding, runId, startedAt });
          return { state: "observing", runId, startedAt, deadlineAt: startedAt + 180_000 };
        },
        async finish(_root, id, binding) {
          const entry = active.get(id);
          assert.ok(entry);
          assert.equal(entry.binding, binding);
          assert.equal(closed.includes(id), false);
          closed.push(id);
          const { startedAt, runId } = entry;
          const terminalAt = Date.now();
          // Turn 2 switches into a provider and back, with the same final window.
          const changed = closed.length === 2;
          return {
            state: "completed", runId, startedAt, terminalAt, endedAt: terminalAt, elapsedMs: terminalAt - startedAt,
            samples: 20, events: changed ? 2 : 0, classification: changed ? "ambiguous" : "unchanged",
            providerTransitions: changed ? 1 : 0, diagnosticTransitions: 0,
            otherTransitions: changed ? 1 : 0, ambiguousTransitions: 0, nativeFinalSha256: "a".repeat(64),
            transitionTiming: {
              entries: changed ? [{ offsetMs: 40, owner: "provider" }, { offsetMs: 140, owner: "unrelated" }] : [],
              omitted: 0,
            },
          };
        },
      };
      service = new BridgeService(bridgeConfig, { foregroundObserver });

      // 1. Preflight & sessions list hide non-allowlisted chat and flag wedged chat's pending undelivered message.
      const preflight = await service.preflight({ targetId: "agy-desktop" });
      assert.equal(preflight.targetHealthy, true);
      assert.equal(preflight.antigravityReadiness?.sidecarHealthy, true);
      assert.equal(preflight.antigravityReadiness?.allowlistedCount, 2);
      assert.equal(preflight.antigravityReadiness?.sendReadyCount, 1);

      const listed = await service.listSessions({ targetId: "agy-desktop" });
      assert.equal(listed.sessions.length, 2);
      assert.equal(
        listed.sessions.some((s) => s.sessionId === unallowedId),
        false,
      );
      const wedgedSummary = listed.sessions.find((s) => s.sessionId === allowedWedgedId);
      assert.equal(wedgedSummary?.canSend, false);
      assert.match(wedgedSummary?.sendBlockedReason ?? "", /undelivered/i);

      // 2. Attempting to send to the wedged conversation refuses pre-send with zero messages sent.
      await assert.rejects(
        () =>
          service!.startExistingHandoff({
            targetId: "agy-desktop",
            existingSession: { sessionId: allowedWedgedId },
            envelope: {
              schemaVersion: "0.2",
              requestId: "req-wedged-1",
              workspaceId: env.workspaceDir,
              title: "Should refuse pre-send",
              outcome: "Check pre-send undelivered guard refuses cleanly.",
              mode: "investigate",
              publisherOwner: "none",
              gitContext: {
                repoId: "local/test",
                pinnedBaseCommitSha: "0".repeat(40),
              },
              requestedCapabilities: {
                allowCodeEdit: false,
                allowBranchPush: false,
                allowManagedPublishStage: false,
              },
              advisoryInstructions: [],
              priorEvidence: [],
              acceptanceCriteria: ["Zero messages sent when undelivered queue is non-empty."],
            },
          }),
        (err: unknown) =>
          err instanceof BridgeError &&
          err.code === "TARGET_UNAVAILABLE" &&
          /Zero messages were sent/i.test(err.message),
      );

      // 3. Start background handoff on Coordinator Main -> Turn 1 uses 1 tool and returns CONTINUE_AUTONOMOUSLY.
      const envelope1 = {
        schemaVersion: "0.2" as const,
        requestId: "req-agy-live-1",
        workspaceId: env.workspaceDir,
        title: "Inspect subsystem state",
        outcome: "Inspect subsystem state in existing Antigravity conversation.",
        mode: "investigate" as const,
        publisherOwner: "none" as const,
        gitContext: {
          repoId: "local/test",
          pinnedBaseCommitSha: "0".repeat(40),
        },
        requestedCapabilities: {
          allowCodeEdit: false,
          allowBranchPush: false,
          allowManagedPublishStage: false,
        },
        advisoryInstructions: [],
        priorEvidence: [],
        acceptanceCriteria: ["Return structured status without UI focus theft."],
      };

      const turn1 = await service.startExistingHandoff({
        targetId: "agy-desktop",
        existingSession: { title: "Coordinator Main" },
        envelope: envelope1,
        waitBudgetMs: 10_000,
      });

      assert.equal(turn1.lifecycleStatus, "settled");
      assert.equal(turn1.orchestratorDirective.action, "CONTINUE_AUTONOMOUSLY");
      assert.equal(turn1.foregroundEvidence?.state, observeForeground ? "verified" : undefined);
      assert.equal(turn1.observed.antigravityDesktop?.mailboxState, "read");
      assert.equal(turn1.observed.antigravityDesktop?.toolsUsedCount, 1);
      assert.equal(turn1.observed.antigravityDesktop?.model, "gemini-4-neon-high");
      assert.deepEqual(turn1.observed.antigravityDesktop?.nativeTurnRange, {
        startStepIndex: 1,
        endStepIndex: 4,
      });

      // Idempotent retry with exact same requestId returns same handoffId without resending.
      if (observeForeground) {
        await service.close();
        service = new BridgeService(bridgeConfig, { foregroundObserver });
        assert.deepEqual(service.inspectHandoff({
          handoffId: turn1.handoffId, expectedTurnId: turn1.turnId,
        }).foregroundEvidence, turn1.foregroundEvidence);
      }
      const replay = await service.startExistingHandoff({
        targetId: "agy-desktop",
        existingSession: { title: "Coordinator Main" },
        envelope: envelope1,
        waitBudgetMs: 5_000,
      });
      assert.equal(replay.handoffId, turn1.handoffId);
      assert.equal(replay.turnNumber, 1);
      assert.deepEqual(replay.foregroundEvidence, turn1.foregroundEvidence);
      assert.equal(closed.length, observeForeground ? 1 : 0);

      // Mutated contract with same requestId fails closed with INVALID_CONTRACT_CONFLICT.
      await assert.rejects(
        () =>
          service!.startExistingHandoff({
            targetId: "agy-desktop",
            existingSession: { title: "Coordinator Main" },
            envelope: { ...envelope1, outcome: "Different mutated outcome text!" },
          }),
        (err: unknown) => err instanceof BridgeError && err.code === "INVALID_CONTRACT_CONFLICT",
      );

      // 4. Multi-turn follow-up on the same Antigravity Desktop conversation via continueHandoff!
      const turn2 = await service.continueHandoff({
        handoffId: turn1.handoffId,
        intent: "counter_evidence_or_followup",
        message: "Confirmed schema invariant locally; finalize Turn 2.",
        waitBudgetMs: 10_000,
      });
      assert.equal(turn2.turnNumber, 2);
      assert.equal(turn2.lifecycleStatus, "settled");
      assert.equal(turn2.orchestratorDirective.action, "COMPLETE");
      assert.equal(turn2.observed.antigravityDesktop?.toolsUsedCount, 1);
      assert.deepEqual(turn2.observed.antigravityDesktop?.nativeTurnRange, {
        startStepIndex: 5,
        endStepIndex: 8,
      });
      assert.equal(turn2.foregroundEvidence?.state, observeForeground ? "unverified" : undefined);
      assert.equal(active.size, observeForeground ? 2 : 0);
      assert.deepEqual(closed, [...active.keys()]);
      if (observeForeground) {
        assert.equal(new Set([...active.values()].map(entry => entry.binding)).size, 2);
        const result = turn2.foregroundEvidence!;
        assert.equal(result.observation.state, "completed");
        assert.equal(result.observation.providerTransitions, 1);
        assert.equal(result.observation.otherTransitions, 1);
        assert.equal(result.phaseSummary.state, "recorded");
        assert.deepEqual(result.phaseSummary.counts?.startup, { provider: 1, unrelated: 1 });
        assert.deepEqual(service.inspectHandoff({
          handoffId: turn2.handoffId, expectedTurnId: turn2.turnId,
        }).foregroundEvidence, result);
      }
    } finally {
      daemon?.stop();
      await service?.close();
      env.cleanup();
    }
  }

  it("detects post-send undelivered wake stall without resending, then settles cleanly on attach after wake", async () => {
    const workerMod = (await import(SIDECAR_WORKER_URL)) as SidecarWorkerModule;
    const env = createFakeAntigravityEnv();
    let daemon: ReturnType<SidecarWorkerModule["startSidecarDaemon"]> | undefined;
    let service: BridgeService | undefined;

    try {
      const dormantConvId = "44444444-4444-4444-8444-444444444444";
      env.upsertConversation({
        conversationId: dormantConvId,
        title: "Dormant Tab",
        stepCount: 1,
      });
      env.appendTranscriptRow(dormantConvId, {
        step_index: 0,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: new Date().toISOString(),
        content: "Initial turn.",
      });

      // Fake agentapi that ONLY deposits into mailbox + undelivered/ without waking the idle conversation!
      const dormantAgentApiScript = join(env.rootDir, "dormant-agentapi.mjs");
      const sendCountFile = join(env.rootDir, "send-count.txt");
      writeFileSync(sendCountFile, "0", "utf8");
      writeFileSync(
        dormantAgentApiScript,
        [
          'import { mkdirSync, readFileSync, writeFileSync } from "node:fs";',
          'import { join } from "node:path";',
          "const [, convId, prompt] = process.argv.slice(2);",
          `const appDir = ${JSON.stringify(env.appDir)};`,
          `const countFile = ${JSON.stringify(sendCountFile)};`,
          "const n = Number(readFileSync(countFile, 'utf8')) + 1;",
          "writeFileSync(countFile, String(n));",
          "const msgId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';",
          "const nowIso = new Date().toISOString();",
          'const msgDir = join(appDir, "brain", convId, ".system_generated", "messages");',
          'mkdirSync(join(msgDir, "undelivered"), { recursive: true });',
          "writeFileSync(join(msgDir, `${msgId}.json`), JSON.stringify({",
          "  id: msgId, recipient: convId, sender: 'system', priority: 'MESSAGE_PRIORITY_HIGH',",
          "  timestamp: nowIso, content: prompt,",
          "  sourceMetadata: { sidecar: { sidecarId: 'clawhandoff-antigravity/bridge' } }",
          "}) + '\\n');",
          "writeFileSync(join(msgDir, 'undelivered', msgId), '');",
        ].join("\n"),
        "utf8",
      );

      daemon = workerMod.startSidecarDaemon({
        dataDir: env.sidecarDataDir,
        env: {
          ...process.env,
          CLAWHANDOFF_AGENTAPI_EXECUTABLE: process.execPath,
          CLAWHANDOFF_AGENTAPI_PREFIX_ARGS: JSON.stringify([dormantAgentApiScript]),
        },
        heartbeatIntervalMs: 2_000,
        pollIntervalMs: 30,
      });

      service = new BridgeService({
        dataDir: join(env.rootDir, "bridge-data"),
        targets: {
          "agy-dormant": {
            transport: "antigravity-desktop",
            targetId: "agy-dormant",
            allowedConversationIds: [dormantConvId],
            antigravityDir: env.appDir,
            sidecarDataDir: env.sidecarDataDir,
            wakeGraceMs: 500,
          },
        },
      });

      const stalled = await service.startExistingHandoff({
        targetId: "agy-dormant",
        existingSession: { sessionId: dormantConvId },
        envelope: {
          schemaVersion: "0.2",
          requestId: "req-dormant-stall-1",
          workspaceId: env.workspaceDir,
          title: "Wake stall check",
          outcome: "Verify undelivered wake stall transitions to uncertain without resending.",
          mode: "investigate",
          publisherOwner: "none",
          gitContext: {
            repoId: "local/test",
            pinnedBaseCommitSha: "0".repeat(40),
          },
          requestedCapabilities: {
            allowCodeEdit: false,
            allowBranchPush: false,
            allowManagedPublishStage: false,
          },
          advisoryInstructions: [],
          priorEvidence: [],
          acceptanceCriteria: ["Never resend duplicate prompts on wake stall."],
        },
        waitBudgetMs: 3_000,
      });

      assert.equal(stalled.lifecycleStatus, "uncertain");
      assert.equal(stalled.orchestratorDirective.action, "ESCALATE_TO_HUMAN");
      assert.equal(stalled.observed.antigravityDesktop?.mailboxState, "pending_undelivered");
      assert.equal(stalled.observed.deliveryDiagnosis?.sent, "yes");
      assert.equal(stalled.observed.deliveryDiagnosis?.retrySafe, false);
      assert.equal(readFileSync(sendCountFile, "utf8"), "1");

      // Now simulate the desktop conversation waking up and consuming the queued message!
      const msgJson = JSON.parse(
        readFileSync(
          join(
            env.appDir,
            "brain",
            dormantConvId,
            ".system_generated",
            "messages",
            "dddddddd-dddd-4ddd-8ddd-dddddddddddd.json",
          ),
          "utf8",
        ),
      ) as { content: string };
      env.markMailboxRead(dormantConvId, "dddddddd-dddd-4ddd-8ddd-dddddddddddd");
      const nowIso = new Date().toISOString();
      env.appendTranscriptRow(dormantConvId, {
        step_index: 1,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        created_at: nowIso,
        content: `The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=${nowIso} sender=system priority=MESSAGE_PRIORITY_HIGH content=${msgJson.content}\n</SYSTEM_MESSAGE>`,
      });
      env.appendTranscriptRow(dormantConvId, {
        step_index: 2,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: nowIso,
        model: "gemini-4-hydrogen-tiered-high",
        content:
          'Woke and answered.\n\n```handoff-result\n{\n  "disposition": "completed",\n  "summaryDelta": "Recovered after wake without duplicate send.",\n  "blockers": [],\n  "claimedChecks": []\n}\n```',
      });
      env.upsertConversation({
        conversationId: dormantConvId,
        title: "Dormant Tab",
        stepCount: 3,
      });

      const recovered = await service.attachHandoff({
        handoffId: stalled.handoffId,
        waitBudgetMs: 3_000,
      });
      assert.equal(recovered.lifecycleStatus, "settled");
      assert.equal(recovered.orchestratorDirective.action, "COMPLETE");
      assert.equal(recovered.observed.antigravityDesktop?.mailboxState, "read");
      // Still strictly 1 send total!
      assert.equal(readFileSync(sendCountFile, "utf8"), "1");
    } finally {
      daemon?.stop();
      await service?.close();
      env.cleanup();
    }
  });

  it("surfaces executor model-key construction errors from conversations/<id>.db without leaking content", async () => {
    const workerMod = (await import(SIDECAR_WORKER_URL)) as SidecarWorkerModule;
    const env = createFakeAntigravityEnv();
    let daemon: ReturnType<SidecarWorkerModule["startSidecarDaemon"]> | undefined;
    let service: BridgeService | undefined;

    try {
      const errConvId = "55555555-5555-4555-8555-555555555555";
      env.upsertConversation({
        conversationId: errConvId,
        title: "Broken Model Tab",
        stepCount: 2,
      });
      env.appendTranscriptRow(errConvId, {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: new Date().toISOString(),
        content: "Earlier ok.",
      });

      const errAgentApiScript = join(env.rootDir, "err-agentapi.mjs");
      writeFileSync(
        errAgentApiScript,
        [
          'import { mkdirSync, writeFileSync } from "node:fs";',
          'import { join } from "node:path";',
          'import { DatabaseSync } from "node:sqlite";',
          "const [, convId, prompt] = process.argv.slice(2);",
          `const appDir = ${JSON.stringify(env.appDir)};`,
          "const msgId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';",
          "const nowIso = new Date().toISOString();",
          'const msgDir = join(appDir, "brain", convId, ".system_generated", "messages");',
          'mkdirSync(join(msgDir, "undelivered"), { recursive: true });',
          "writeFileSync(join(msgDir, `${msgId}.json`), JSON.stringify({",
          "  id: msgId, recipient: convId, sender: 'system', priority: 'MESSAGE_PRIORITY_HIGH',",
          "  timestamp: nowIso, content: prompt",
          "}) + '\\n');",
          "writeFileSync(join(msgDir, 'undelivered', msgId), '');",
          'mkdirSync(join(appDir, "conversations"), { recursive: true });',
          'const db = new DatabaseSync(join(appDir, "conversations", `${convId}.db`));',
          "db.exec('CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, status INTEGER NOT NULL, step_payload BLOB NOT NULL)');",
          "db.prepare('INSERT OR REPLACE INTO steps (idx, status, step_payload) VALUES (2, 3, ?)').run(Buffer.from('failed to construct executor: unknown model key MODEL_TEST_REMOVED: model not found'));",
          "db.close();",
        ].join("\n"),
        "utf8",
      );

      daemon = workerMod.startSidecarDaemon({
        dataDir: env.sidecarDataDir,
        env: {
          ...process.env,
          CLAWHANDOFF_AGENTAPI_EXECUTABLE: process.execPath,
          CLAWHANDOFF_AGENTAPI_PREFIX_ARGS: JSON.stringify([errAgentApiScript]),
        },
        heartbeatIntervalMs: 2_000,
        pollIntervalMs: 30,
      });

      service = new BridgeService({
        dataDir: join(env.rootDir, "bridge-data"),
        targets: {
          "agy-err": {
            transport: "antigravity-desktop",
            targetId: "agy-err",
            allowedConversationIds: [errConvId],
            antigravityDir: env.appDir,
            sidecarDataDir: env.sidecarDataDir,
            wakeGraceMs: 10_000,
          },
        },
      });

      const res = await service.startExistingHandoff({
        targetId: "agy-err",
        existingSession: { sessionId: errConvId },
        envelope: {
          schemaVersion: "0.2",
          requestId: "req-exec-err-1",
          workspaceId: env.workspaceDir,
          title: "Executor failure check",
          outcome: "Verify executor construction failure is diagnosed immediately.",
          mode: "investigate",
          publisherOwner: "none",
          gitContext: {
            repoId: "local/test",
            pinnedBaseCommitSha: "0".repeat(40),
          },
          requestedCapabilities: {
            allowCodeEdit: false,
            allowBranchPush: false,
            allowManagedPublishStage: false,
          },
          advisoryInstructions: [],
          priorEvidence: [],
          acceptanceCriteria: ["Surface MODEL_TEST_REMOVED executor error."],
        },
        waitBudgetMs: 4_000,
      });

      assert.equal(res.lifecycleStatus, "uncertain");
      assert.equal(res.orchestratorDirective.action, "ESCALATE_TO_HUMAN");
      assert.equal(res.observed.antigravityDesktop?.executorError?.modelKey, "MODEL_TEST_REMOVED");
      assert.equal(res.observed.deliveryDiagnosis?.category, "provider_error");
      assert.equal(res.observed.deliveryDiagnosis?.retrySafe, false);
    } finally {
      daemon?.stop();
      await service?.close();
      env.cleanup();
    }
  });
});
