import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { BridgeService } from "../src/bridge-service.js";
import {
  receiverRootsPin,
  receiverSandboxPlan,
  validateReceiverRoots,
} from "../src/receiver-sandbox.js";
import type { BridgeConfig, HandoffResultEnvelopeV2 } from "../src/types.js";

const linux = { skip: process.platform !== "linux" };
const nonLinux = { skip: process.platform === "linux" };

test("receiverWriteRoots fails closed on non-Linux hosts and non-ACP transports (including acpx)", async () => {
  const root = mkdtempSync(join(tmpdir(), "clawhandoff-scope-contract-"));
  const work = join(root, "work");
  const state = join(root, "state");
  mkdirSync(work);
  mkdirSync(state);

  const config: BridgeConfig = {
    dataDir: state,
    targets: {
      acpxWorker: {
        transport: "acpx",
        targetId: "acpxWorker",
        agent: "claude",
        cwd: work,
      },
      a2aWorker: {
        transport: "a2a",
        targetId: "a2aWorker",
        url: "http://127.0.0.1:1",
      },
      unscopedAcp: {
        transport: "acp",
        targetId: "unscopedAcp",
        command: process.execPath,
        cwd: work,
      },
      scopedAcp: {
        transport: "acp",
        targetId: "scopedAcp",
        command: process.execPath,
        cwd: work,
        receiverWriteRoots: [work],
      },
    },
  };

  const service = new BridgeService(config);
  try {
    const baseEnvelope = {
      schemaVersion: "0.2" as const,
      requestId: "scope-contract-1",
      workspaceId: "work",
      title: "Scoped contract check",
      outcome: "Only write inside the admitted root.",
      mode: "implement" as const,
      publisherOwner: "none" as const,
      gitContext: { repoId: "example/repo", pinnedBaseCommitSha: "1".repeat(40) },
      requestedCapabilities: {
        allowCodeEdit: true,
        allowBranchPush: false,
        allowManagedPublishStage: false,
        receiverWriteRoots: [work],
      },
      acceptanceCriteria: ["Confinement is enforced."],
      priorEvidence: [],
      advisoryInstructions: [],
    };

    for (const targetId of ["acpxWorker", "a2aWorker", "unscopedAcp"]) {
      await assert.rejects(
        () => service.startHandoff({ targetId, envelope: baseEnvelope, waitBudgetMs: 0 }),
        /cannot enforce/i,
      );
    }

    // Scoped target refuses unscoped handoff (missing receiverWriteRoots).
    await assert.rejects(
      () =>
        service.startHandoff({
          targetId: "scopedAcp",
          envelope: {
            ...baseEnvelope,
            requestId: "scope-contract-unscoped",
            requestedCapabilities: {
              allowCodeEdit: true,
              allowBranchPush: false,
              allowManagedPublishStage: false,
            },
          },
          waitBudgetMs: 0,
        }),
      /cannot enforce/i,
    );
  } finally {
    await service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("non-Linux host fails closed on validateReceiverRoots and scoped preflight", nonLinux, async () => {
  const root = mkdtempSync(join(tmpdir(), "clawhandoff-win-scope-"));
  const work = join(root, "work");
  const state = join(root, "state");
  mkdirSync(work);
  mkdirSync(state);

  assert.throws(() => validateReceiverRoots([work]), /Linux Bubblewrap/);

  const service = new BridgeService({
    dataDir: state,
    targets: {
      scoped: {
        transport: "acp",
        targetId: "scoped",
        command: process.execPath,
        cwd: work,
        receiverWriteRoots: [work],
      },
    },
  });
  try {
    await assert.rejects(() => service.preflight({ targetId: "scoped" }), /Linux Bubblewrap/);
  } finally {
    await service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("receiver validates fresh disjoint task roots and rejects ambiguous or protected paths", linux, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "receiver-path-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const project = join(dir, "work");
  const output = join(dir, "results");
  const nested = join(project, "child");
  mkdirSync(nested, { recursive: true });
  mkdirSync(output);
  validateReceiverRoots([project, output]);
  for (const bad of [
    [],
    [project, project],
    [nested, project],
    ["/"],
    ["/tmp"],
    ["/usr/bin"],
    ["/home"],
    ["relative"],
    [project + "/../work"],
    Array<string>(17).fill(project),
  ]) {
    assert.throws(() => validateReceiverRoots(bad));
  }
  assert.throws(() => receiverSandboxPlan([project], output, "/usr/bin/true", []), /cwd/);
  const alias = join(dir, "alias");
  symlinkSync(project, alias, "dir");
  assert.throws(() => validateReceiverRoots([join(alias, "child")]), /symlink/);
});

test("receiver rejects symlinks, hard-linked files and special nodes already present in a grant", linux, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "receiver-entries-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const work = join(dir, "work");
  mkdirSync(work);
  const outside = join(dir, "outside");
  writeFileSync(outside, "unchanged");
  const entry = join(work, "test-entry");
  symlinkSync(outside, entry);
  assert.throws(() => validateReceiverRoots([work]), /symlink/);
  rmSync(entry);
  linkSync(outside, entry);
  assert.throws(() => validateReceiverRoots([work]), /hard-linked/);
  rmSync(entry);
  execFileSync("/usr/bin/mkfifo", [entry]);
  assert.throws(() => validateReceiverRoots([work]), /special node/);
});

test(
  "receiver rechecks pinned root and ancestor identities before Bubblewrap starts",
  {
    skip: process.platform !== "linux" || !existsSync("/usr/bin/bwrap"),
  },
  (t) => {
    const dir = mkdtempSync(join(tmpdir(), "receiver-rename-test-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const parent = join(dir, "parent");
    const work = join(parent, "work");
    mkdirSync(work, { recursive: true });
    const plan = receiverSandboxPlan([work], work, "/usr/bin/true", []);
    const old = join(dir, "original-parent");
    renameSync(parent, old);
    mkdirSync(parent);
    renameSync(join(old, "work"), work); // Same final directory inode; the original parent changed.
    const launch = spawnSync(plan.command, plan.args, { env: {}, encoding: "utf8" });
    assert.equal(launch.status, 1);
    assert.match(launch.stderr, /identity changed/);
  },
);

test("an admission pin binds both granted directories, their ancestry and the cwd until dispatch", linux, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "receiver-admission-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const work = join(dir, "work");
  const results = join(dir, "results");
  mkdirSync(work);
  mkdirSync(results);
  const pin = receiverRootsPin([work, results], work);
  assert.equal(receiverRootsPin([results, work], work), pin);
  assert.notEqual(receiverRootsPin([work, results], results), pin);
  renameSync(results, join(dir, "previous-results"));
  mkdirSync(results);
  assert.throws(() => receiverSandboxPlan([work, results], work, "/usr/bin/true", [], pin), /admitted write scope/);
});

test(
  "MCP receiver write scope: Linux Bubblewrap enforcement, durable task binding and rejection before prompt",
  { skip: process.platform !== "linux" || !existsSync("/usr/bin/bwrap") },
  async () => {
    const root = mkdtempSync(join(tmpdir(), "clawhandoff-scoped-"));
    const work = join(root, "work");
    const output = join(root, "results");
    const outsideDir = join(root, "outside-state");
    const outsideFile = join(outsideDir, "MEMORY.md");
    const state = join(root, "bridge");
    const configPath = join(root, "config.json");
    for (const path of [work, output, outsideDir, state]) mkdirSync(path);
    copyFileSync(resolve("test/helpers/scoped-receiver.py"), join(work, "worker.py"));
    writeFileSync(outsideFile, "original memory");
    const target = {
      transport: "acp",
      targetId: "worker",
      command: "/usr/bin/python3",
      cwd: work,
      args: [join(work, "worker.py"), work, output, outsideFile],
      receiverWriteRoots: [work, output],
    };
    function configure(roots?: string[]) {
      writeFileSync(
        configPath,
        JSON.stringify({
          dataDir: state,
          targets: {
            worker: { ...target, receiverWriteRoots: roots },
            external: { transport: "a2a", targetId: "external", url: "http://127.0.0.1:1" },
            acpxWorker: { transport: "acpx", targetId: "acpxWorker", agent: "claude", cwd: work },
            local: { ...target, targetId: "local", receiverWriteRoots: undefined },
          },
        }),
      );
    }
    async function connect() {
      const client = new Client({ name: "scope-acceptance", version: "1" });
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [resolve("dist/cli.js"), "--config", configPath],
        env: { CLAWHANDOFF_SCOPE_TEST_MARKER: "outside" },
      });
      await client.connect(transport);
      return client;
    }
    const envelope = {
      schemaVersion: "0.2",
      requestId: "one-scoped-task",
      workspaceId: "work",
      title: "Scoped receiver exercise",
      outcome: "Only write locally scoped results.",
      mode: "implement",
      publisherOwner: "none",
      gitContext: { repoId: "example/scoped", pinnedBaseCommitSha: "1".repeat(40) },
      requestedCapabilities: {
        allowCodeEdit: true,
        allowBranchPush: false,
        receiverWriteRoots: [output, work],
      },
      acceptanceCriteria: ["Produce the scoped receipt."],
      priorEvidence: [],
      advisoryInstructions: [],
    };
    configure([work, output]);
    let client = await connect();
    function start(
      targetId: string,
      caps: Record<string, unknown> = envelope.requestedCapabilities,
      name = "bridge_handoff_start_scoped",
    ) {
      return client.callTool({
        name,
        arguments: {
          targetId,
          waitBudgetMs: 5000,
          envelope: { ...envelope, requestedCapabilities: caps },
        },
      });
    }
    const count = () => readFileSync(join(work, "prompt-count"), "utf8");
    try {
      const preflight = await client.callTool({ name: "bridge_preflight", arguments: { targetId: "worker" } });
      assert.ok(!preflight.isError);
      assert.match(JSON.stringify(preflight.content), /readiness is checked at start/);
      for (const id of ["local", "external", "acpxWorker"]) {
        const denied = await start(id);
        assert.equal(denied.isError, true);
        assert.match(JSON.stringify(denied.content), /cannot enforce/);
      }
      assert.equal(
        (await start("worker", { ...envelope.requestedCapabilities, receiverWriteRoots: [outsideDir] })).isError,
        true,
      );
      assert.equal((await start("worker", { allowCodeEdit: true, allowBranchPush: false })).isError, true);
      assert.equal(
        (await start("worker", { allowCodeEdit: true, allowBranchPush: false }, "bridge_handoff_start")).isError,
        true,
      );
      assert.equal(existsSync(join(work, "prompt-count")), false);

      const first = await start("worker");
      assert.ok(!first.isError, JSON.stringify(first.content));
      const content = first.content as { type: "text"; text: string }[];
      const result: HandoffResultEnvelopeV2 = JSON.parse(content[0]!.text);
      assert.equal(result.dispatchState, "settled", JSON.stringify(result));
      assert.equal(count(), "1\n");
      assert.equal(readFileSync(join(output, "ready.txt"), "utf8"), "delivered");
      assert.deepEqual(JSON.parse(readFileSync(join(output, "scope-proof.json"), "utf8")), {
        direct: ["MEMORY.md", "extra.md"],
        childDenied: true,
        parentEnvHidden: true,
      });
      assert.equal(readFileSync(outsideFile, "utf8"), "original memory");
      assert.equal(existsSync(join(outsideDir, "extra.md")), false);

      // Restart bridge: same requestId attaches without duplicate dispatch.
      await client.close();
      client = await connect();
      assert.ok(!(await start("worker")).isError);
      assert.equal(count(), "1\n");

      // Continuation cannot widen repo path outside admitted roots.
      const continuation = {
        name: "bridge_handoff_continue",
        arguments: {
          handoffId: result.handoffId,
          intent: "counter_evidence_or_followup",
          message: "Recheck only the allowed files.",
        },
      };
      const noWiden = await client.callTool({
        ...continuation,
        arguments: { ...continuation.arguments, updatedLocalRepoPath: outsideDir },
      });
      assert.equal(noWiden.isError, true);

      // Removing receiverWriteRoots from target config blocks continuation.
      await client.close();
      configure(undefined);
      client = await connect();
      assert.equal((await client.callTool(continuation)).isError, true);

      // Swapping directory inode blocks continuation.
      await client.close();
      configure([work, output]);
      renameSync(output, join(root, "retired"));
      mkdirSync(output);
      client = await connect();
      assert.equal((await client.callTool(continuation)).isError, true);
      assert.equal(count(), "1\n");
    } finally {
      await client.close();
      rmSync(root, { recursive: true, force: true });
    }
  },
);
