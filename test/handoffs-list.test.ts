import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  BridgeService,
  ClaudeDesignArtifactVerifier,
  createBridgeMcpServer,
  GitArtifactVerifier,
  loadBridgeConfig,
} from "../src/index.js";
import type { HandoffEnvelopeV2 } from "../src/types.js";
import { createTempGitFixture } from "./helpers/git-fixture.js";

const FAKE_GH_CLI = resolve(process.cwd(), "test/helpers/fake-gh-cli.mjs");
const FAKE_ACPX_RUNTIME = resolve(process.cwd(), "test/helpers/fake-acpx-runtime.mjs");
const FAKE_ACP_AGENT = resolve(process.cwd(), "test/helpers/fake-acp-agent.mjs");

function resultBlock(payload: Record<string, unknown>): string {
  return `Done.\n\`\`\`handoff-result\n${JSON.stringify(payload, null, 2)}\n\`\`\``;
}

test("bridge_handoffs_list: lists and filters stored handoffs across transports via service and MCP", async () => {
  const fixture = createTempGitFixture();
  const dataDir = mkdtempSync(join(tmpdir(), "clawhandoff-list-test-"));
  const ghStateFile = join(dataDir, "fake-gh-state.json");
  const acpxStateFile = join(dataDir, "acpx-script.json");
  const acpStateFile = join(dataDir, "acp-state.json");
  const configPath = join(dataDir, "bridge.json");

  const baseSha = fixture.commitFile("src/app.ts", "export const ok = true;\n", "base");
  fixture.git(["push", "origin", "main"]);
  writeFileSync(ghStateFile, JSON.stringify({ openPrs: [] }), "utf8");
  writeFileSync(
    acpxStateFile,
    JSON.stringify({
      queuedTurns: [
        {
          delayMs: 10,
          replyText: resultBlock({
            disposition: "completed",
            summaryDelta: "First acpx task settled.",
            blockers: [],
            claimedChecks: [],
          }),
        },
        {
          delayMs: 5_000,
          replyText: "still running",
        },
      ],
    }),
    "utf8",
  );
  writeFileSync(
    acpStateFile,
    JSON.stringify({
      sessions: {},
      queuedPrompts: [
        {
          replyText: resultBlock({
            disposition: "completed",
            summaryDelta: "ACP task settled.",
            blockers: [],
            claimedChecks: [],
          }),
        },
      ],
    }),
    "utf8",
  );

  writeFileSync(
    configPath,
    JSON.stringify({
      dataDir,
      ghCliPath: FAKE_GH_CLI,
      defaultPublisherOwner: "none",
      targets: {
        "acpx-worker": {
          transport: "acpx",
          targetId: "acpx-worker",
          agent: "codex",
          cwd: fixture.workRepoDir,
          acpxRuntimePath: FAKE_ACPX_RUNTIME,
        },
        "acp-worker": {
          transport: "acp",
          targetId: "acp-worker",
          agent: "codex",
          command: process.execPath,
          args: [FAKE_ACP_AGENT, acpStateFile],
          cwd: fixture.workRepoDir,
        },
      },
    }),
    "utf8",
  );

  const prevEnv = {
    FAKE_GH_STATE_FILE: process.env.FAKE_GH_STATE_FILE,
    FAKE_ACPX_STATE_FILE: process.env.FAKE_ACPX_STATE_FILE,
  };
  process.env.FAKE_GH_STATE_FILE = ghStateFile;
  process.env.FAKE_ACPX_STATE_FILE = acpxStateFile;

  const makeEnvelope = (requestId: string, title: string): HandoffEnvelopeV2 => ({
    schemaVersion: "0.2",
    requestId,
    workspaceId: "ws",
    title,
    outcome: "Investigate and summarize findings.",
    mode: "investigate",
    publisherOwner: "none",
    gitContext: {
      repoId: "example/app",
      localRepoPath: fixture.workRepoDir,
      remoteUrlOrPath: fixture.originBareDir,
      pinnedBaseCommitSha: baseSha,
    },
    requestedCapabilities: {
      allowCodeEdit: false,
      allowBranchPush: false,
      allowManagedPublishStage: false,
    },
    acceptanceCriteria: ["Findings summarized"],
    advisoryInstructions: [],
    priorEvidence: [],
  });

  const service = new BridgeService(loadBridgeConfig(configPath));
  const server = createBridgeMcpServer(service);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "handoffs-list-test", version: "0.1.0" });

  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    // 1. Settled acpx handoff
    const h1 = await service.startHandoff({
      targetId: "acpx-worker",
      waitBudgetMs: 2_000,
      envelope: makeEnvelope("list-req-1", "First acpx handoff"),
    });
    assert.equal(h1.lifecycleStatus, "settled");

    // 2. Settled acp handoff
    const h2 = await service.startHandoff({
      targetId: "acp-worker",
      waitBudgetMs: 2_000,
      envelope: makeEnvelope("list-req-2", "Second acp handoff"),
    });
    assert.equal(h2.lifecycleStatus, "settled");

    // 3. Running acpx handoff
    const h3 = await service.startHandoff({
      targetId: "acpx-worker",
      waitBudgetMs: 30,
      envelope: makeEnvelope("list-req-3", "Third running acpx handoff"),
    });
    assert.equal(h3.lifecycleStatus, "running");

    // Check MCP tool registration and invocation.
    const tools = await client.listTools();
    const listTool = tools.tools.find((t) => t.name === "bridge_handoffs_list");
    assert.ok(listTool, "bridge_handoffs_list must be registered on MCP server");
    assert.equal(listTool.annotations?.readOnlyHint, true);

    const allRes = await client.callTool({ name: "bridge_handoffs_list", arguments: {} });
    const allBody = JSON.parse((allRes.content as Array<{ text: string }>)[0]!.text) as {
      count: number;
      handoffs: Array<Record<string, unknown>>;
    };
    assert.equal(allBody.count, 3);
    assert.equal(allBody.handoffs[0]!.handoffId, h3.handoffId);
    assert.equal(allBody.handoffs[0]!.transport, "acpx");
    assert.equal(allBody.handoffs[0]!.lifecycleStatus, "running");
    assert.equal(allBody.handoffs[1]!.transport, "acp");
    assert.equal(allBody.handoffs[1]!.directiveAction, "COMPLETE");

    // Filter by targetId
    const byTarget = service.listHandoffs({ targetId: "acp-worker" });
    assert.equal(byTarget.count, 1);
    assert.equal(byTarget.handoffs[0]!.handoffId, h2.handoffId);

    // Filter by lifecycleStatus
    const runningOnly = service.listHandoffs({ lifecycleStatus: "running" });
    assert.equal(runningOnly.count, 1);
    assert.equal(runningOnly.handoffs[0]!.handoffId, h3.handoffId);

    // Respect limit
    const limited = service.listHandoffs({ limit: 2 });
    assert.equal(limited.count, 2);

    // Abort the running handoff so the fake timer clears cleanly.
    await service.abortHandoff({ handoffId: h3.handoffId, reason: "cleanup" });

    // Confirm unified verifier exports satisfy the ArtifactVerifier contract.
    assert.equal(new ClaudeDesignArtifactVerifier().kind, "claude-design");
    assert.equal(typeof GitArtifactVerifier, "function");
  } finally {
    await client.close();
    await server.close();
    await service.close();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});
