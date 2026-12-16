import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import {
  BridgeService,
  CLAWHANDOFF_VERIFIED_HANDOFF_EXTENSION_URI,
  type A2ATargetConfig,
  type HandoffEnvelopeV2,
} from "../src/index.js";
import { createTempGitFixture } from "./helpers/git-fixture.js";

const FAKE_GH_CLI = resolve(process.cwd(), "test/helpers/fake-gh-cli.mjs");

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((res, rej) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => res(Buffer.concat(chunks).toString("utf8")));
    req.on("error", rej);
  });
}

async function startMockServer(handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void) {
  const server = createServer((req, res) => {
    void Promise.resolve(handler(req, res)).catch((err) => {
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "application/json" });
      }
      res.end(JSON.stringify({ error: String(err) }));
    });
  });
  await new Promise<void>((res) => server.listen(0, "127.0.0.1", res));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Failed to bind mock HTTP server.");
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return {
    baseUrl,
    close: () => new Promise<void>((res) => server.close(() => res())),
  };
}

function makeTestEnv(target: A2ATargetConfig) {
  const fixture = createTempGitFixture();
  const baseSha = fixture.commitFile("src/app.ts", "export const v = 1;\n", "base");
  fixture.git(["push", "origin", "main"]);
  const dataDir = mkdtempSync(join(tmpdir(), "clawhandoff-a2a-sse-"));
  const ghState = join(dataDir, "gh-state.json");
  writeFileSync(ghState, JSON.stringify({ openPrs: [] }), "utf8");
  const prevGh = process.env.FAKE_GH_STATE_FILE;
  process.env.FAKE_GH_STATE_FILE = ghState;

  const makeEnvelope = (overrides: Partial<HandoffEnvelopeV2> = {}): HandoffEnvelopeV2 => ({
    schemaVersion: "0.2",
    requestId: `a2a-sse-${Math.random().toString(36).slice(2)}`,
    workspaceId: "ws",
    title: "A2A SSE streaming & extension verification",
    outcome: "Inspect remote artifacts and return verified summary.",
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
    acceptanceCriteria: ["Return verified summary."],
    advisoryInstructions: [],
    priorEvidence: [],
    ...overrides,
  });

  const config = {
    dataDir,
    ghCliPath: FAKE_GH_CLI,
    defaultPublisherOwner: "none" as const,
    targets: { [target.targetId]: target },
  };

  return {
    config,
    makeEnvelope,
    cleanup: () => {
      if (prevGh === undefined) delete process.env.FAKE_GH_STATE_FILE;
      else process.env.FAKE_GH_STATE_FILE = prevGh;
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

test("A2A v1.0 SSE streaming: SendStreamingMessage, mid-stream drop recovery via SubscribeToTask, A2A-Extensions & verifiedArtifacts", async () => {
  const sampleDigest = "a".repeat(64);
  const seenMethods: string[] = [];
  const seenExtensionHeaders: string[] = [];
  let sendCount = 0;

  const srv = await startMockServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/.well-known/agent-card.json") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          name: "A2A-v1-Stream-Agent",
          version: "1.0.0",
          capabilities: {
            streaming: true,
            extensions: [
              {
                uri: CLAWHANDOFF_VERIFIED_HANDOFF_EXTENSION_URI,
                description: "Structured verified handoff artifacts",
                required: false,
              },
              {
                uri: "https://example.org/extensions/audit/v1",
                description: "Audit trail",
                required: false,
              },
            ],
          },
          supportedInterfaces: [{ url: `${srv.baseUrl}/rpc`, protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
        }),
      );
      return;
    }

    const body = JSON.parse(await readBody(req)) as { id: string; method: string; params: Record<string, unknown> };
    seenMethods.push(body.method);
    const reqExt = String(req.headers["a2a-extensions"] ?? "");
    seenExtensionHeaders.push(reqExt);
    const requestedList = reqExt.split(",").map((s) => s.trim()).filter(Boolean);
    const activated = requestedList.filter(
      (u) => u === CLAWHANDOFF_VERIFIED_HANDOFF_EXTENSION_URI || u === "https://example.org/extensions/audit/v1",
    );

    if (body.method === "SendStreamingMessage") {
      sendCount += 1;
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "A2A-Extensions": activated.join(", "),
      });
      // Emit initial task snapshot (working), then drop the SSE stream abruptly to force SubscribeToTask recovery!
      res.write(
        `data: ${JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            task: {
              id: "task-sse-1",
              contextId: "ctx-sse-1",
              status: { state: "TASK_STATE_WORKING" },
            },
          },
        })}\n\n`,
      );
      res.end();
      return;
    }

    if (body.method === "SubscribeToTask") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "A2A-Extensions": activated.join(", "),
      });
      // Emit chunked artifactUpdate (append) + verified artifact DataPart + final statusUpdate
      res.write(
        `data: ${JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            artifactUpdate: {
              taskId: "task-sse-1",
              contextId: "ctx-sse-1",
              append: false,
              artifact: {
                artifactId: "report-1",
                name: "verification-report.json",
                metadata: {
                  [CLAWHANDOFF_VERIFIED_HANDOFF_EXTENSION_URI]: {
                    sha256: sampleDigest,
                    status: "verified",
                    uri: "artifact://verification-report.json",
                  },
                },
                parts: [
                  {
                    text: 'Streamed part 1.\n```handoff-result\n{"disposition":"completed","summaryDelta":"SSE ok",',
                  },
                ],
              },
            },
          },
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            artifactUpdate: {
              taskId: "task-sse-1",
              contextId: "ctx-sse-1",
              append: true,
              artifact: {
                artifactId: "report-1",
                parts: [{ text: '"blockers":[],"claimedChecks":[]}\n```' }],
              },
            },
          },
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            statusUpdate: {
              taskId: "task-sse-1",
              contextId: "ctx-sse-1",
              final: true,
              status: { state: "TASK_STATE_COMPLETED" },
            },
          },
        })}\n\n`,
      );
      res.end();
      return;
    }

    res.writeHead(404);
    res.end();
  });

  const env = makeTestEnv({
    transport: "a2a",
    targetId: "a2a-v1-sse",
    url: srv.baseUrl,
    requestedExtensions: ["https://example.org/extensions/audit/v1"],
  });

  const svc = new BridgeService(env.config);
  try {
    const pre = await svc.preflight({ targetId: "a2a-v1-sse" });
    assert.equal(pre.targetHealthy, true);
    assert.equal(pre.agentCard?.streaming, true);
    assert.equal(pre.agentCard?.extensions?.length, 2);
    assert(pre.agentCard?.negotiatedExtensions?.includes(CLAWHANDOFF_VERIFIED_HANDOFF_EXTENSION_URI));
    assert(pre.agentCard?.negotiatedExtensions?.includes("https://example.org/extensions/audit/v1"));

    const res = await svc.startHandoff({
      targetId: "a2a-v1-sse",
      waitBudgetMs: 3_000,
      envelope: env.makeEnvelope(),
    });

    assert.equal(sendCount, 1, "Mid-stream drop must recover via SubscribeToTask without re-sending");
    assert.deepEqual(seenMethods, ["SendStreamingMessage", "SubscribeToTask"]);
    assert.equal(res.lifecycleStatus, "settled");
    assert.equal(res.orchestratorDirective.action, "COMPLETE");
    assert.equal(res.reported?.summaryDelta, "SSE ok");
    assert.equal(res.observed.a2a?.protocolVersion, "1.0");
    assert.equal(res.observed.a2a?.transportMode, "sse");
    assert.equal(res.observed.a2a?.verifiedHandoffExtensionActive, true);
    assert(res.observed.a2a?.activatedExtensions.includes("https://example.org/extensions/audit/v1"));
    assert.equal(res.observed.a2a?.verifiedArtifacts?.length, 1);
    assert.equal(res.observed.a2a?.verifiedArtifacts?.[0]?.sha256, sampleDigest);
    assert.equal(res.observed.a2a?.verifiedArtifacts?.[0]?.status, "verified");
    assert(seenExtensionHeaders.every((h) => h.includes(CLAWHANDOFF_VERIFIED_HANDOFF_EXTENSION_URI)));
  } finally {
    await svc.close();
    await srv.close();
    env.cleanup();
  }
});

test("A2A v0.3 SSE fallback + X-A2A-Extensions: falls back cleanly from tasks/resubscribe -32601 to tasks/get", async () => {
  const seenMethods: string[] = [];
  let seenV03Header = "";
  let getCount = 0;

  const srv = await startMockServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/.well-known/agent.json") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          name: "A2A-v03-Fallback",
          protocolVersion: "0.3.0",
          url: `${srv.baseUrl}/rpc`,
          capabilities: {
            streaming: true,
            extensions: [{ uri: "https://example.org/extensions/v03/v1" }],
          },
        }),
      );
      return;
    }
    if (req.method === "GET" && req.url === "/.well-known/agent-card.json") {
      res.writeHead(404);
      res.end();
      return;
    }
    const body = JSON.parse(await readBody(req)) as { id: string; method: string };
    seenMethods.push(body.method);
    seenV03Header = String(req.headers["x-a2a-extensions"] ?? "");

    if (body.method === "message/stream") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "X-A2A-Extensions": "https://example.org/extensions/v03/v1",
      });
      res.write(
        `data: ${JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: { kind: "task", id: "task-v03-1", status: { state: "working" } },
        })}\n\n`,
      );
      res.end();
      return;
    }

    if (body.method === "tasks/resubscribe") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "Method not found" } }));
      return;
    }

    if (body.method === "tasks/get") {
      getCount += 1;
      res.writeHead(200, {
        "Content-Type": "application/json",
        "X-A2A-Extensions": "https://example.org/extensions/v03/v1",
      });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            kind: "task",
            id: "task-v03-1",
            status: {
              state: "completed",
              message: {
                kind: "message",
                role: "agent",
                parts: [
                  {
                    kind: "text",
                    text: '```handoff-result\n{"disposition":"completed","summaryDelta":"v03 poll fallback ok","blockers":[],"claimedChecks":[]}\n```',
                  },
                ],
              },
            },
          },
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const env = makeTestEnv({
    transport: "a2a",
    targetId: "a2a-v03",
    url: srv.baseUrl,
    requestedExtensions: ["https://example.org/extensions/v03/v1"],
  });
  const svc = new BridgeService(env.config);
  try {
    const res = await svc.startHandoff({
      targetId: "a2a-v03",
      waitBudgetMs: 3_000,
      envelope: env.makeEnvelope(),
    });
    assert.equal(res.lifecycleStatus, "settled");
    assert.equal(res.reported?.summaryDelta, "v03 poll fallback ok");
    assert.equal(seenV03Header, "https://example.org/extensions/v03/v1");
    assert.deepEqual(seenMethods, ["message/stream", "tasks/resubscribe", "tasks/get"]);
    assert.equal(getCount, 1);
    assert.equal(res.observed.a2a?.protocolVersion, "0.3");
    assert.deepEqual(res.observed.a2a?.activatedExtensions, ["https://example.org/extensions/v03/v1"]);
  } finally {
    await svc.close();
    await srv.close();
    env.cleanup();
  }
});

test("A2A extensions fail-closed: rejects missing server-required extension, unactivated client-required extension, and SSE redirects", async () => {
  let mode: "server-required" | "decline-client-required" | "sse-redirect" = "server-required";
  const srv = await startMockServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/.well-known/agent-card.json") {
      res.writeHead(200, { "Content-Type": "application/json" });
      if (mode === "server-required") {
        res.end(
          JSON.stringify({
            name: "Strict-Server",
            capabilities: {
              streaming: true,
              extensions: [{ uri: "https://example.org/extensions/mandatory/v1", required: true }],
            },
            supportedInterfaces: [{ url: `${srv.baseUrl}/rpc`, protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
          }),
        );
      } else {
        res.end(
          JSON.stringify({
            name: "Declining-Server",
            capabilities: {
              streaming: true,
              extensions: [{ uri: "https://example.org/extensions/mandatory/v1", required: false }],
            },
            supportedInterfaces: [{ url: `${srv.baseUrl}/rpc`, protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
          }),
        );
      }
      return;
    }

    if (mode === "sse-redirect") {
      res.writeHead(302, { Location: "https://evil.example/steal" });
      res.end();
      return;
    }

    // Mode "decline-client-required": omit A2A-Extensions response header
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(
      `data: ${JSON.stringify({
        jsonrpc: "2.0",
        id: "1",
        result: { task: { id: "t1", status: { state: "TASK_STATE_COMPLETED" } } },
      })}\n\n`,
    );
    res.end();
  });

  try {
    // 1. Server declares required:true extension not configured on client -> CONTRACT_VIOLATION on preflight
    const env1 = makeTestEnv({ transport: "a2a", targetId: "strict-1", url: srv.baseUrl });
    const svc1 = new BridgeService(env1.config);
    try {
      await assert.rejects(() => svc1.preflight({ targetId: "strict-1" }), /requires extension\(s\) not declared/i);
    } finally {
      await svc1.close();
      env1.cleanup();
    }

    // 2. Client requires extension that server advertises in card but declines in A2A-Extensions response -> CONTRACT_VIOLATION
    mode = "decline-client-required";
    const env2 = makeTestEnv({
      transport: "a2a",
      targetId: "strict-2",
      url: srv.baseUrl,
      requiredExtensions: ["https://example.org/extensions/mandatory/v1"],
    });
    const svc2 = new BridgeService(env2.config);
    try {
      await assert.rejects(
        () => svc2.startHandoff({ targetId: "strict-2", waitBudgetMs: 1_000, envelope: env2.makeEnvelope() }),
        /did not activate required extension/i,
      );
      const strictHandoff = svc2.listHandoffs({ targetId: "strict-2" }).handoffs[0];
      assert.ok(strictHandoff);
      const inspected = svc2.inspectHandoff({ handoffId: strictHandoff.handoffId });
      assert.equal(inspected.observed.deliveryDiagnosis?.phase, "pre_send");
      assert.equal(inspected.observed.deliveryDiagnosis?.sent, "no");
      assert.equal(inspected.observed.deliveryDiagnosis?.category, "contract");
      assert.equal(inspected.observed.deliveryDiagnosis?.retrySafe, false);
    } finally {
      await svc2.close();
      env2.cleanup();
    }

    // 3. SSE endpoint returns 302 redirect -> blocked fail-closed with CONTRACT_VIOLATION
    mode = "sse-redirect";
    const env3 = makeTestEnv({ transport: "a2a", targetId: "strict-3", url: srv.baseUrl });
    const svc3 = new BridgeService(env3.config);
    try {
      await assert.rejects(
        () => svc3.startHandoff({ targetId: "strict-3", waitBudgetMs: 1_000, envelope: env3.makeEnvelope() }),
        /redirect.*disabled/i,
      );
    } finally {
      await svc3.close();
      env3.cleanup();
    }
  } finally {
    await srv.close();
  }
});

test("A2A resource bounds (CWE-400): rejects oversized Agent Card JSON, unterminated SSE frames, and excessive artifacts", async () => {
  let scenario: "huge-card" | "huge-sse-frame" | "too-many-artifacts" = "huge-card";
  const srv = await startMockServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/.well-known/agent-card.json") {
      res.writeHead(200, { "Content-Type": "application/json" });
      if (scenario === "huge-card") {
        res.end(JSON.stringify({ name: "Huge", pad: "x".repeat(600 * 1024) }));
      } else {
        res.end(
          JSON.stringify({
            name: "Bounded-Test",
            capabilities: { streaming: true },
            supportedInterfaces: [{ url: `${srv.baseUrl}/rpc`, protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
          }),
        );
      }
      return;
    }

    if (scenario === "huge-sse-frame") {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write("data: " + "A".repeat(1_100 * 1024));
      res.end();
      return;
    }

    if (scenario === "too-many-artifacts") {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      for (let i = 0; i < 70; i += 1) {
        res.write(
          `data: ${JSON.stringify({
            jsonrpc: "2.0",
            id: "1",
            result: {
              artifactUpdate: {
                taskId: "t-flood",
                artifact: { artifactId: `a-${i}`, parts: [{ text: "ok" }] },
              },
            },
          })}\n\n`,
        );
      }
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    // 1. Oversized Agent Card rejected before parsing full body
    const env1 = makeTestEnv({ transport: "a2a", targetId: "bound-1", url: srv.baseUrl });
    const svc1 = new BridgeService(env1.config);
    try {
      await assert.rejects(() => svc1.preflight({ targetId: "bound-1" }), /exceeded maximum allowed response size/i);
    } finally {
      await svc1.close();
      env1.cleanup();
    }

    // 2. Oversized unterminated SSE frame rejected with CONTRACT_VIOLATION
    scenario = "huge-sse-frame";
    const env2 = makeTestEnv({ transport: "a2a", targetId: "bound-2", url: srv.baseUrl });
    const svc2 = new BridgeService(env2.config);
    try {
      await assert.rejects(
        () => svc2.startHandoff({ targetId: "bound-2", waitBudgetMs: 2_000, envelope: env2.makeEnvelope() }),
        /exceeded maximum frame size/i,
      );
    } finally {
      await svc2.close();
      env2.cleanup();
    }

    // 3. Excessive distinct artifacts rejected with CONTRACT_VIOLATION
    scenario = "too-many-artifacts";
    const env3 = makeTestEnv({ transport: "a2a", targetId: "bound-3", url: srv.baseUrl });
    const svc3 = new BridgeService(env3.config);
    try {
      await assert.rejects(
        () => svc3.startHandoff({ targetId: "bound-3", waitBudgetMs: 2_000, envelope: env3.makeEnvelope() }),
        /exceeded maximum retained artifacts/i,
      );
    } finally {
      await svc3.close();
      env3.cleanup();
    }
  } finally {
    await srv.close();
  }
});
