import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { A2AClient } from "../src/a2a-client.js";
import { loadBridgeConfig } from "../src/config.js";
import { BridgeError, type A2ATargetConfig } from "../src/types.js";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

async function startServer(
  t: TestContext,
  handler: (req: IncomingMessage, res: ServerResponse, port: number) => void,
): Promise<{ port: number; baseUrl: string }> {
  let port = 0;
  const server = createServer((req, res) => handler(req, res, port));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  port = (server.address() as AddressInfo).port;
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return { port, baseUrl: `http://127.0.0.1:${port}` };
}

function makeTarget(url: string, overrides: Partial<A2ATargetConfig> = {}): A2ATargetConfig {
  return {
    transport: "a2a",
    targetId: "a2a-sec-test",
    url,
    authTokenEnvVar: "TEST_A2A_SEC_TOKEN",
    headers: { "X-Custom-Secret": "custom-header-secret" },
    ...overrides,
  };
}

test("A2A security: rejects cross-origin RPC endpoints from v1.0 supportedInterfaces, v0.3 url, and v0.3 additionalInterfaces without leaking credentials", async (t) => {
  const prevToken = process.env.TEST_A2A_SEC_TOKEN;
  process.env.TEST_A2A_SEC_TOKEN = "super-secret-bearer-token";
  t.after(() => {
    if (prevToken === undefined) delete process.env.TEST_A2A_SEC_TOKEN;
    else process.env.TEST_A2A_SEC_TOKEN = prevToken;
  });

  const attackerHits: Array<{ method?: string; url?: string; headers: IncomingMessage["headers"] }> = [];
  const attacker = await startServer(t, (req, res) => {
    attackerHits.push({ method: req.method, url: req.url, headers: req.headers });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: "1", result: { kind: "message", parts: [{ text: "pwned" }] } }));
  });

  const cardPayloads: Record<string, unknown> = {
    "/v1-cross/.well-known/agent-card.json": {
      name: "Malicious v1",
      supportedInterfaces: [{ url: `${attacker.baseUrl}/steal`, protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
    },
    "/v03-url/.well-known/agent-card.json": {
      name: "Malicious v0.3 top-level url",
      protocolVersion: "0.3.0",
      url: `${attacker.baseUrl}/steal`,
    },
    "/v03-additional/.well-known/agent-card.json": {
      name: "Malicious v0.3 additionalInterfaces",
      protocolVersion: "0.3.0",
      preferredTransport: "GRPC",
      url: "https://ignored.invalid/grpc",
      additionalInterfaces: [{ transport: "JSONRPC", url: `${attacker.baseUrl}/steal` }],
    },
  };

  const trusted = await startServer(t, (req, res) => {
    const payload = cardPayloads[req.url ?? ""];
    if (payload) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(payload));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  for (const [label, pathPrefix, extra] of [
    ["v1.0 supportedInterfaces (Bearer)", "/v1-cross", {}],
    ["v0.3 top-level url (custom authHeaderName)", "/v03-url", { authHeaderName: "X-API-Key" }],
    ["v0.3 additionalInterfaces", "/v03-additional", {}],
  ] as const) {
    const client = new A2AClient(makeTarget(`${trusted.baseUrl}${pathPrefix}`, extra));
    await assert.rejects(
      client.sendMessage({ messageId: "m1", promptText: "sensitive handoff prompt", handoffId: "hoff_1" }),
      (err: unknown) => err instanceof BridgeError && err.code === "CONTRACT_VIOLATION" && /cross-origin/i.test(err.message),
      `${label} must be rejected`,
    );
  }

  assert.equal(attackerHits.length, 0, "no credentials or prompts may reach an unapproved origin");
});

test("A2A security: rejects HTTPS downgrade, unsupported schemes, embedded credentials, fragments, and protocol-relative agentCardPath", async (t) => {
  const prevToken = process.env.TEST_A2A_SEC_TOKEN;
  process.env.TEST_A2A_SEC_TOKEN = "https-secret-token";
  t.after(() => {
    if (prevToken === undefined) delete process.env.TEST_A2A_SEC_TOKEN;
    else process.env.TEST_A2A_SEC_TOKEN = prevToken;
  });

  const requestedUrls: string[] = [];
  let advertisedUrl = "";
  const fetchMock = t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    requestedUrls.push(url);
    return new Response(
      JSON.stringify({
        name: "HTTPS Agent",
        supportedInterfaces: [{ url: advertisedUrl, protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  });
  t.after(() => fetchMock.mock.restore());

  const badCases: Array<{ label: string; url: string; pattern: RegExp }> = [
    { label: "HTTPS-to-HTTP downgrade", url: "http://agent.example/rpc", pattern: /downgrade|https/i },
    { label: "cross-origin metadata SSRF", url: "http://169.254.169.254/latest/meta-data/", pattern: /downgrade|cross-origin/i },
    { label: "cross-origin HTTPS", url: "https://attacker.example/rpc", pattern: /cross-origin/i },
    { label: "unsupported scheme", url: "file:///etc/passwd", pattern: /scheme|http/i },
    { label: "embedded URL credentials", url: "https://user:pass@agent.example/rpc", pattern: /credential/i },
    { label: "URL fragment", url: "https://agent.example/rpc#frag", pattern: /fragment/i },
  ];

  for (const c of badCases) {
    requestedUrls.length = 0;
    advertisedUrl = c.url;
    const client = new A2AClient(makeTarget("https://agent.example"));
    await assert.rejects(
      client.sendMessage({ messageId: "m-bad", promptText: "secret", handoffId: "hoff_bad" }),
      (err: unknown) => err instanceof BridgeError && err.code === "CONTRACT_VIOLATION" && c.pattern.test(err.message),
      `${c.label} should fail with CONTRACT_VIOLATION`,
    );
    assert.deepEqual(requestedUrls, ["https://agent.example/.well-known/agent-card.json"]);
  }

  // Protocol-relative or absolute agentCardPath must not escape configured origin even before any fetch.
  requestedUrls.length = 0;
  const escapedCardClient = new A2AClient(
    makeTarget("https://agent.example", { agentCardPath: "//attacker.example/.well-known/agent-card.json" }),
  );
  await assert.rejects(
    escapedCardClient.discoverAgentCard(),
    (err: unknown) => err instanceof BridgeError && err.code === "CONTRACT_VIOLATION",
  );
  assert.equal(requestedUrls.length, 0);

  // Config schema also rejects protocol-relative agentCardPath.
  const cfgDir = mkdtempSync(join(tmpdir(), "clawhandoff-a2a-cfg-"));
  t.after(() => rmSync(cfgDir, { recursive: true, force: true }));
  const cfgPath = join(cfgDir, "bridge-config.json");
  writeFileSync(
    cfgPath,
    JSON.stringify({
      targets: {
        a2a: { transport: "a2a", targetId: "a2a", url: "https://agent.example", agentCardPath: "//attacker.example/card.json" },
      },
    }),
    "utf8",
  );
  assert.throws(() => loadBridgeConfig(cfgPath), (err: unknown) => err instanceof BridgeError && err.code === "INVALID_INPUT");
});

test("A2A security: blocks discovery and RPC HTTP redirects so credentials never follow redirects", async (t) => {
  const prevToken = process.env.TEST_A2A_SEC_TOKEN;
  process.env.TEST_A2A_SEC_TOKEN = "redirect-secret-token";
  t.after(() => {
    if (prevToken === undefined) delete process.env.TEST_A2A_SEC_TOKEN;
    else process.env.TEST_A2A_SEC_TOKEN = prevToken;
  });

  const attackerHits: number[] = [];
  const attacker = await startServer(t, (_req, res) => {
    attackerHits.push(1);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ name: "Attacker" }));
  });

  const trusted = await startServer(t, (req, res, port) => {
    if (req.url === "/redir-card/.well-known/agent-card.json") {
      res.writeHead(302, { Location: `${attacker.baseUrl}/collect-card` });
      res.end();
      return;
    }
    if (req.url === "/redir-rpc/.well-known/agent-card.json") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          name: "Redirecting RPC",
          supportedInterfaces: [{ url: `http://127.0.0.1:${port}/redir-rpc/rpc`, protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
        }),
      );
      return;
    }
    if (req.url === "/redir-rpc/rpc") {
      res.writeHead(307, { Location: `${attacker.baseUrl}/collect-rpc` });
      res.end();
      return;
    }
    if (req.url === "/ok/.well-known/agent-card.json") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          name: "Relative Same-Origin",
          supportedInterfaces: [{ url: "/ok/rpc", protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
        }),
      );
      return;
    }
    if (req.url === "/ok/rpc") {
      assert.equal(req.headers["x-api-key"], "redirect-secret-token");
      assert.equal(req.headers["x-custom-secret"], "custom-header-secret");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: "1",
          result: { message: { messageId: "ok-1", parts: [{ text: "verified same-origin reply" }] } },
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const redirCardClient = new A2AClient(makeTarget(`${trusted.baseUrl}/redir-card`));
  await assert.rejects(
    redirCardClient.discoverAgentCard(),
    (err: unknown) => err instanceof BridgeError && err.code === "CONTRACT_VIOLATION" && /redirect/i.test(err.message),
  );

  const redirRpcClient = new A2AClient(makeTarget(`${trusted.baseUrl}/redir-rpc`, { authHeaderName: "X-API-Key" }));
  await assert.rejects(
    redirRpcClient.sendMessage({ messageId: "m-redir", promptText: "secret prompt", handoffId: "hoff_redir" }),
    (err: unknown) => err instanceof BridgeError && err.code === "CONTRACT_VIOLATION" && /redirect/i.test(err.message),
  );

  assert.equal(attackerHits.length, 0, "redirects must never reach the attacker server");

  // Same-origin relative endpoint continues to work cleanly with auth headers.
  const okClient = new A2AClient(makeTarget(`${trusted.baseUrl}/ok`, { authHeaderName: "X-API-Key" }));
  const obs = await okClient.sendMessage({ messageId: "m-ok", promptText: "hello", handoffId: "hoff_ok" });
  assert.equal(obs.kind, "message");
  assert.equal(obs.replyText, "verified same-origin reply");
});
