#!/usr/bin/env node
/**
 * Opt-in live smoke script for `transport: "acpx"`.
 * Requires `acpx` (>=0.23.0) installed in the workspace/environment or `CLAWHANDOFF_ACPX_RUNTIME_PATH`.
 *
 * Usage:
 *   node scripts/acpx-live-smoke.mjs --agent codex [--cwd .] [--model ...] [--mode-id ...] [--runtime-path ...]
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { BridgeService } from "../dist/index.js";

function parseArgs(argv) {
  const out = new Map();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("--")) continue;
    const next = argv[i + 1];
    if (!next || next.startsWith("--")) {
      out.set(arg.slice(2), "true");
    } else {
      out.set(arg.slice(2), next);
      i += 1;
    }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const agent = args.get("agent") ?? "codex";
const cwd = resolve(args.get("cwd") ?? process.cwd());
const model = args.get("model");
const modeId = args.get("mode-id");
const runtimePath = args.get("runtime-path") ?? process.env.CLAWHANDOFF_ACPX_RUNTIME_PATH;

const dataDir = mkdtempSync(join(tmpdir(), "clawhandoff-acpx-live-smoke-"));
const service = new BridgeService({
  dataDir,
  defaultPublisherOwner: "none",
  targets: {
    smoke: {
      transport: "acpx",
      targetId: "smoke",
      agent,
      cwd,
      ...(model ? { model } : {}),
      ...(modeId ? { modeId } : {}),
      ...(runtimePath ? { acpxRuntimePath: runtimePath } : {}),
      permissionMode: "approve-reads",
    },
  },
});

try {
  const preflight = await service.preflight({ targetId: "smoke" });
  console.log(JSON.stringify({ step: "preflight", targetHealthy: preflight.targetHealthy, availableCount: preflight.availableAgentIds.length, remediation: preflight.remediation }, null, 2));
  if (!preflight.targetHealthy) {
    process.exitCode = 1;
  } else if (args.get("send") === "true") {
    const started = await service.startHandoff({
      targetId: "smoke",
      waitBudgetMs: 60_000,
      envelope: {
        schemaVersion: "0.2",
        requestId: `acpx-smoke-${Date.now()}`,
        workspaceId: cwd,
        title: "acpx live smoke probe",
        outcome: "Reply with a short confirmation JSON handoff-result block without editing files.",
        mode: "investigate",
        publisherOwner: "none",
        gitContext: { repoId: "local/smoke", pinnedBaseCommitSha: "0".repeat(40) },
        requestedCapabilities: { allowCodeEdit: false, allowBranchPush: false, allowManagedPublishStage: false },
        advisoryInstructions: [],
        priorEvidence: [],
        acceptanceCriteria: ["Read-only confirmation reply."],
      },
    });
    console.log(JSON.stringify({
      step: "handoff",
      handoffId: started.handoffId,
      lifecycleStatus: started.lifecycleStatus,
      action: started.orchestratorDirective.action,
    }, null, 2));
  }
} finally {
  await service.close();
  rmSync(dataDir, { recursive: true, force: true });
}
