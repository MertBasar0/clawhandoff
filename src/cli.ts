#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { BridgeService } from "./bridge-service.js";
import {
  DEFAULT_ANTIGRAVITY_SIDECAR_ID,
  inspectAntigravitySidecarHealth,
  installAntigravityCompanionPlugin,
} from "./antigravity-desktop-session.js";
import { buildClaudeReceiverPolicy } from "./claude-receiver-hook.js";
import { loadBridgeConfig } from "./config.js";
import { createBridgeMcpServer } from "./mcp-server.js";

function parseConfigArg(argv: readonly string[]): string | undefined {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--config" && typeof argv[i + 1] === "string") {
      return argv[i + 1];
    }
  }
  return undefined;
}

function getFlag(argv: readonly string[], name: string): string | undefined {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === name && typeof argv[i + 1] === "string") {
      return argv[i + 1];
    }
  }
  return undefined;
}

function getFlags(argv: readonly string[], name: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === name && typeof argv[i + 1] === "string") {
      out.push(argv[i + 1]!);
    }
  }
  return out;
}

function parseWaitMs(argv: readonly string[]): number | undefined {
  const raw = getFlag(argv, "--wait-ms");
  if (raw === undefined) return undefined;
  const num = Number(raw);
  if (!Number.isInteger(num) || num < 0 || num > 120_000) {
    throw new Error(`Invalid --wait-ms "${raw}". Expected an integer between 0 and 120000.`);
  }
  return num;
}

async function runCliCommand(command: string, args: readonly string[]): Promise<boolean> {
  if (command === "sessions-list") {
    const configPath = getFlag(args, "--config");
    const targetId = getFlag(args, "--target");
    if (!targetId) {
      throw new Error(
        "Usage: clawhandoff sessions-list --config <config.json> --target <targetId> [--title <title>]",
      );
    }
    const service = new BridgeService(loadBridgeConfig(configPath));
    try {
      const result = await service.listSessions({ targetId, title: getFlag(args, "--title") });
      process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    } finally {
      await service.close();
    }
    return true;
  }

  if (command === "session-read") {
    const configPath = getFlag(args, "--config");
    const targetId = getFlag(args, "--target");
    const sessionId = getFlag(args, "--session-id");
    const cliSessionId = getFlag(args, "--cli-session-id");
    const title = getFlag(args, "--title");
    if (!targetId || (!sessionId && !cliSessionId && !title)) {
      throw new Error(
        "Usage: clawhandoff session-read --config <config.json> --target <targetId> (--session-id <local_...> | --cli-session-id <uuid> | --title <title>)",
      );
    }
    const service = new BridgeService(loadBridgeConfig(configPath));
    try {
      const result = await service.readSession({ targetId, sessionId, cliSessionId, title });
      process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    } finally {
      await service.close();
    }
    return true;
  }

  if (command === "claude-design-send") {
    const configPath = getFlag(args, "--config");
    const taskFile = getFlag(args, "--task");
    const waitBudgetMs = parseWaitMs(args);
    const hasDesignCanvasFlag = args.includes("--design-canvas");
    const designCanvasTitle = getFlag(args, "--design-canvas-title");
    const designCanvasSlug = getFlag(args, "--design-canvas-slug");
    const cliDesignCanvas =
      hasDesignCanvasFlag || designCanvasTitle !== undefined || designCanvasSlug !== undefined
        ? designCanvasTitle !== undefined || designCanvasSlug !== undefined
          ? {
              enabled: true,
              ...(designCanvasTitle !== undefined ? { title: designCanvasTitle } : {}),
              ...(designCanvasSlug !== undefined ? { typeSlug: designCanvasSlug } : {}),
            }
          : true
        : undefined;
    let payload: unknown;

    if (taskFile) {
      const raw = JSON.parse(readFileSync(taskFile, "utf8")) as Record<string, unknown>;
      let merged: Record<string, unknown> = waitBudgetMs !== undefined ? { ...raw, waitBudgetMs } : { ...raw };
      if (cliDesignCanvas !== undefined) {
        if (typeof merged.designTask === "object" && merged.designTask !== null) {
          merged = {
            ...merged,
            designTask: { ...(merged.designTask as Record<string, unknown>), designCanvas: cliDesignCanvas },
          };
        } else {
          merged = { ...merged, designCanvas: cliDesignCanvas };
        }
      }
      payload = merged;
    } else {
      const targetId = getFlag(args, "--target");
      const requestId = getFlag(args, "--request-id");
      const title = getFlag(args, "--title");
      const sessionId = getFlag(args, "--session-id");
      const cliSessionId = getFlag(args, "--cli-session-id");
      const expectedCwd = getFlag(args, "--expected-cwd");
      const workspaceRoot = getFlag(args, "--workspace-root");
      const briefArg = getFlag(args, "--brief");
      const briefFile = getFlag(args, "--brief-file");
      const taskTitle = getFlag(args, "--task-title");
      const files = getFlags(args, "--file");
      const acceptanceCriteria = getFlags(args, "--criterion");
      const outputFiles = getFlags(args, "--output-file");
      const outputDirectories = getFlags(args, "--output-dir");
      const brief = briefFile ? readFileSync(briefFile, "utf8") : briefArg;

      if (!targetId || !requestId || !brief || (!title && !sessionId && !cliSessionId)) {
        throw new Error(
          "Usage: clawhandoff claude-design-send --config <config.json> (--task <task.json> | --target <targetId> --request-id <id> (--title <title> | --session-id <local_...>) [--expected-cwd <dir>] (--brief <text> | --brief-file <path>) [--file <path> ...] [--criterion <text> ...] [--output-file <path> ...] [--output-dir <dir> ...] [--design-canvas] [--design-canvas-title <title>] [--design-canvas-slug <slug>]) [--wait-ms <ms>]",
        );
      }

      payload = {
        targetId,
        existingSession: {
          ...(sessionId ? { sessionId } : {}),
          ...(cliSessionId ? { cliSessionId } : {}),
          ...(title ? { title } : {}),
          ...(expectedCwd ? { expectedCwd } : {}),
        },
        designTask: {
          requestId,
          ...(taskTitle ? { title: taskTitle } : {}),
          brief,
          files,
          ...(workspaceRoot ? { workspaceRoot } : {}),
          ...(acceptanceCriteria.length > 0 ? { acceptanceCriteria } : {}),
          ...(outputFiles.length > 0 ? { outputFiles } : {}),
          ...(outputDirectories.length > 0 ? { outputDirectories } : {}),
          ...(cliDesignCanvas !== undefined ? { designCanvas: cliDesignCanvas } : {}),
        },
        ...(waitBudgetMs !== undefined ? { waitBudgetMs } : {}),
      };
    }

    const service = new BridgeService(loadBridgeConfig(configPath));
    try {
      const result = await service.startExistingHandoff(payload);
      process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    } finally {
      await service.close();
    }
    return true;
  }

  if (command === "handoff-attach") {
    const configPath = getFlag(args, "--config");
    const handoffId = getFlag(args, "--handoff-id");
    const waitBudgetMs = parseWaitMs(args);
    if (!handoffId) {
      throw new Error(
        "Usage: clawhandoff handoff-attach --config <config.json> --handoff-id <hoff_...> [--wait-ms <ms>]",
      );
    }
    const service = new BridgeService(loadBridgeConfig(configPath));
    try {
      const result = service.withoutRawArtifactReply(await service.attachHandoff({ handoffId, waitBudgetMs }));
      process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    } finally {
      await service.close();
    }
    return true;
  }

  if (command === "handoff-inspect") {
    const configPath = getFlag(args, "--config");
    const handoffId = getFlag(args, "--handoff-id");
    if (!handoffId) {
      throw new Error(
        "Usage: clawhandoff handoff-inspect --config <config.json> --handoff-id <hoff_...>",
      );
    }
    const service = new BridgeService(loadBridgeConfig(configPath));
    try {
      const result = service.inspectHandoff({ handoffId });
      process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    } finally {
      await service.close();
    }
    return true;
  }

  if (command === "receiver-hook") {
    const action = args[0];
    const rest = args.slice(1);
    if (action !== "print-policy") {
      throw new Error(
        "Usage: clawhandoff receiver-hook print-policy --session-id <uuid> --cwd <dir> --write-root <dir> [--write-root <dir>...] [--read-root <dir>...] [--policy-file <path>]",
      );
    }
    const sessionId = getFlag(rest, "--session-id");
    const cwd = getFlag(rest, "--cwd");
    const writeRoots = getFlags(rest, "--write-root");
    const readRoots = getFlags(rest, "--read-root");
    const policyFilePath = getFlag(rest, "--policy-file");
    if (!sessionId || !cwd || writeRoots.length === 0) {
      throw new Error(
        "Usage: clawhandoff receiver-hook print-policy --session-id <uuid> --cwd <dir> --write-root <dir> [--write-root <dir>...] [--read-root <dir>...] [--policy-file <path>]",
      );
    }
    const hookScriptPath = join(dirname(fileURLToPath(import.meta.url)), "claude-receiver-hook.js");
    const generated = buildClaudeReceiverPolicy({
      sessionId,
      cwd,
      writeRoots,
      readRoots,
      policyFilePath,
      hookScriptPath,
    });
    process.stdout.write(JSON.stringify(generated, null, 2) + "\n");
    return true;
  }

  if (command === "antigravity-plugin") {
    const action = args[0] ?? "status";
    const rest = args.slice(1);
    const pluginsDir = getFlag(rest, "--plugins-dir");
    const antigravityDir = getFlag(rest, "--antigravity-dir");
    const sidecarDataDir = getFlag(rest, "--sidecar-data-dir");
    const sidecarId = getFlag(rest, "--sidecar-id") ?? DEFAULT_ANTIGRAVITY_SIDECAR_ID;

    if (action === "install") {
      const installed = installAntigravityCompanionPlugin({
        ...(pluginsDir ? { targetPluginsDir: pluginsDir } : {}),
      });
      const sidecarHealth = inspectAntigravitySidecarHealth({
        antigravityDir,
        sidecarId,
        sidecarDataDir,
      });
      process.stdout.write(
        JSON.stringify(
          {
            installed: true,
            ...installed,
            sidecarHealth,
          },
          null,
          2,
        ) + "\n",
      );
      return true;
    }

    if (action === "status") {
      const sidecarHealth = inspectAntigravitySidecarHealth({
        antigravityDir,
        sidecarId,
        sidecarDataDir,
      });
      process.stdout.write(JSON.stringify({ sidecarHealth }, null, 2) + "\n");
      return true;
    }

    throw new Error(
      "Usage: clawhandoff antigravity-plugin <install|status> [--plugins-dir <dir>] [--antigravity-dir <dir>] [--sidecar-data-dir <dir>]",
    );
  }

  if (command === "antigravity-send") {
    const configPath = getFlag(args, "--config");
    const taskFile = getFlag(args, "--task");
    const waitBudgetMs = parseWaitMs(args);
    let payload: unknown;

    if (taskFile) {
      const raw = JSON.parse(readFileSync(taskFile, "utf8")) as Record<string, unknown>;
      payload = waitBudgetMs !== undefined ? { ...raw, waitBudgetMs } : raw;
    } else {
      const targetId = getFlag(args, "--target");
      const requestId = getFlag(args, "--request-id");
      const sessionId = getFlag(args, "--session-id") ?? getFlag(args, "--conversation-id");
      const title = getFlag(args, "--title");
      const expectedCwd = getFlag(args, "--expected-cwd");
      const outcomeArg = getFlag(args, "--outcome") ?? getFlag(args, "--brief");
      const outcomeFile = getFlag(args, "--outcome-file") ?? getFlag(args, "--brief-file");
      const taskTitle = getFlag(args, "--task-title") ?? "Antigravity Desktop Handoff";
      const workspaceId = getFlag(args, "--workspace-id") ?? expectedCwd ?? "antigravity-desktop";
      const repoId = getFlag(args, "--repo-id") ?? "local/antigravity-desktop";
      const baseSha = getFlag(args, "--base-sha") ?? "0".repeat(40);
      const mode = getFlag(args, "--mode") ?? "investigate";
      const criteria = getFlags(args, "--criterion");
      const outcome = outcomeFile ? readFileSync(outcomeFile, "utf8") : outcomeArg;

      if (!targetId || !requestId || !outcome || (!sessionId && !title)) {
        throw new Error(
          "Usage: clawhandoff antigravity-send --config <config.json> (--task <task.json> | --target <targetId> --request-id <id> (--session-id <uuid> | --title <title>) (--outcome <text> | --outcome-file <path>) [--task-title <title>] [--mode <investigate|implement>] [--criterion <text> ...]) [--wait-ms <ms>]",
        );
      }

      payload = {
        targetId,
        existingSession: {
          ...(sessionId ? { sessionId } : {}),
          ...(title ? { title } : {}),
          ...(expectedCwd ? { expectedCwd } : {}),
        },
        envelope: {
          schemaVersion: "0.2",
          requestId,
          workspaceId,
          title: taskTitle,
          outcome,
          mode,
          publisherOwner: "none",
          gitContext: {
            repoId,
            pinnedBaseCommitSha: baseSha,
          },
          requestedCapabilities: {
            allowCodeEdit: mode === "implement",
            allowBranchPush: false,
            allowManagedPublishStage: false,
          },
          advisoryInstructions: [],
          priorEvidence: [],
          acceptanceCriteria:
            criteria.length > 0
              ? criteria
              : ["Respond accurately in the existing Antigravity Desktop conversation without UI focus disruption."],
        },
        ...(waitBudgetMs !== undefined ? { waitBudgetMs } : {}),
      };
    }

    const service = new BridgeService(loadBridgeConfig(configPath));
    try {
      const result = await service.startExistingHandoff(payload);
      process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    } finally {
      await service.close();
    }
    return true;
  }

  return false;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv[0] && !argv[0].startsWith("-")) {
    const handled = await runCliCommand(argv[0], argv.slice(1));
    if (handled) return;
    throw new Error(
      `Unknown subcommand "${argv[0]}". Supported commands: sessions-list, session-read, claude-design-send, antigravity-plugin, antigravity-send, handoff-attach, handoff-inspect, receiver-hook (or run without a subcommand to start the MCP stdio server).`,
    );
  }

  const configPath = parseConfigArg(argv);
  const config = loadBridgeConfig(configPath);
  const service = new BridgeService(config);
  const server = createBridgeMcpServer(service);
  const transport = new StdioServerTransport();

  let closing = false;
  const shutdown = () => {
    if (closing) return;
    closing = true;
    void service.close().catch(() => {
      process.exitCode = 1;
    });
  };
  process.stdin.once("end", shutdown);
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);

  await server.connect(transport);
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.stack ?? err.message : String(err);
  process.stderr.write(`clawhandoff fatal error: ${message}\n`);
  process.exit(1);
});
