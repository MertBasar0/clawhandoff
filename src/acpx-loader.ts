import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { BridgeError } from "./types.js";

/**
 * Structural contract matching `openclaw/acpx`'s `acpx/runtime` public API (`>=0.23.0`).
 * Declared locally so `@mertbasar0/clawhandoff` compiles and ships with zero hard dependency
 * on `acpx`, `zod@4`, or `@agentclientprotocol/sdk`.
 */
export interface AcpxRuntimeHandle {
  sessionKey: string;
  backend: string;
  runtimeSessionName: string;
  cwd?: string;
  acpxRecordId?: string;
  backendSessionId?: string;
  agentSessionId?: string;
}

export type AcpxRuntimeEvent =
  | {
      type: "text_delta";
      text: string;
      stream?: "output" | "thought";
      tag?: string;
    }
  | {
      type: "status";
      text: string;
      tag?: string;
    }
  | {
      type: "tool_call";
      text: string;
      tag?: string;
      toolCallId?: string;
      status?: string;
    }
  | {
      type: "done";
      stopReason?: string;
    }
  | {
      type: "error";
      message: string;
      code?: string;
      detailCode?: string;
      retryable?: boolean;
    };

export type AcpxTurnResultError = {
  message: string;
  code?: string;
  detailCode?: string;
  retryable?: boolean;
};

export type AcpxRuntimeTurnResult =
  | { status: "completed"; stopReason?: string; _meta?: Record<string, unknown> | null }
  | { status: "cancelled"; stopReason?: string; _meta?: Record<string, unknown> | null }
  | { status: "failed"; error: AcpxTurnResultError };

export interface AcpxRuntimeTurn {
  readonly requestId: string;
  readonly promptStarted: Promise<void>;
  readonly events: AsyncIterable<AcpxRuntimeEvent>;
  readonly result: Promise<AcpxRuntimeTurnResult>;
  cancel(input?: { reason?: string }): Promise<void>;
  closeStream?(input?: { reason?: string }): Promise<void>;
}

export type AcpxSessionWatchResult =
  | { status: "completed" | "cancelled"; stopReason?: string; _meta?: Record<string, unknown> | null }
  | { status: "failed"; error: AcpxTurnResultError };

export type AcpxSessionWatchEvent = { cursor: string } & (
  | { type: "message"; requestId: string | null; message: unknown }
  | { type: "turn_started"; requestId: string }
  | { type: "turn_result"; requestId: string; result: AcpxSessionWatchResult }
);

export interface AcpxAgentRegistry {
  resolve(agentName: string): string | string[];
  list(): string[];
  inspect?(agentId: string): unknown;
}

export interface AcpxSharedRuntimeOptions {
  cwd: string;
  agentRegistry?: AcpxAgentRegistry;
  permissionMode: "approve-all" | "approve-reads" | "deny-all";
  nonInteractivePermissions?: "deny" | "fail";
  timeoutMs?: number;
  ttlMs?: number;
}

export interface AcpxSharedRuntime {
  findSession?(input: {
    sessionKey: string;
    agent: string;
    cwd?: string;
  }): Promise<AcpxRuntimeHandle | undefined>;
  ensureSession(input: {
    sessionKey: string;
    agent: string;
    mode: "persistent" | "oneshot";
    resumeSessionId?: string;
    cwd?: string;
  }): Promise<AcpxRuntimeHandle>;
  startTurn(input: {
    handle: AcpxRuntimeHandle;
    text: string;
    mode: "prompt" | "steer";
    requestId: string;
    timeoutMs?: number;
  }): AcpxRuntimeTurn;
  watchSession?(input: {
    handle: AcpxRuntimeHandle;
    cursor?: string;
    signal?: AbortSignal;
  }): AsyncIterable<AcpxSessionWatchEvent>;
  setModel?(input: { handle: AcpxRuntimeHandle; model: string }): Promise<void>;
  setMode?(input: { handle: AcpxRuntimeHandle; mode: string }): Promise<void>;
  cancel(input: { handle: AcpxRuntimeHandle; reason?: string }): Promise<void>;
  close(input: { handle: AcpxRuntimeHandle; reason: string; discardPersistentState?: boolean }): Promise<void>;
  shutdown?(): Promise<void>;
}

export interface AcpxRuntimeModule {
  createSharedAcpRuntime(options: AcpxSharedRuntimeOptions): AcpxSharedRuntime;
  createAgentRegistry?(params?: { overrides?: Record<string, string | string[]> }): AcpxAgentRegistry;
}

export type AcpxModuleLoader = (
  acpxRuntimePath?: string,
  searchCwd?: string,
) => Promise<AcpxRuntimeModule>;

const ACPX_INSTALL_REMEDIATION =
  'Install "acpx" (>=0.23.0) in the runtime environment or workspace (e.g. `npm install acpx`), set `acpxRuntimePath` (or `CLAWHANDOFF_ACPX_RUNTIME_PATH`) to a local acpx runtime entry, or use `transport: "acp"` for clawhandoff\'s built-in direct ACP stdio client.';

function toImportSpecifier(acpxRuntimePath: string): string {
  if (acpxRuntimePath.startsWith("file://")) {
    return acpxRuntimePath;
  }
  return pathToFileURL(resolve(acpxRuntimePath)).href;
}

function tryResolveFromCwd(searchCwd?: string): string | undefined {
  if (!searchCwd) return undefined;
  try {
    const req = createRequire(join(resolve(searchCwd), "package.json"));
    return pathToFileURL(req.resolve("acpx/runtime")).href;
  } catch {
    return undefined;
  }
}

export async function loadAcpxRuntimeModule(
  acpxRuntimePath?: string,
  searchCwd?: string,
): Promise<AcpxRuntimeModule> {
  const explicitPath = acpxRuntimePath ?? process.env.CLAWHANDOFF_ACPX_RUNTIME_PATH;
  let loaded: unknown;
  let lastError: unknown;

  if (explicitPath) {
    try {
      loaded = await import(toImportSpecifier(explicitPath));
    } catch (err) {
      lastError = err;
    }
  } else {
    const candidates = ["acpx/runtime"];
    const cwdResolved = tryResolveFromCwd(searchCwd);
    if (cwdResolved) {
      candidates.push(cwdResolved);
    }
    for (const candidate of candidates) {
      try {
        loaded = await import(candidate);
        lastError = undefined;
        break;
      } catch (err) {
        lastError = err;
      }
    }
  }

  if (lastError !== undefined) {
    const detail = lastError instanceof Error ? lastError.message : String(lastError);
    throw new BridgeError(
      "TARGET_UNAVAILABLE",
      `Optional acpx runtime module "${explicitPath ?? "acpx/runtime"}" could not be loaded: ${detail}`,
      ACPX_INSTALL_REMEDIATION,
    );
  }

  if (
    !loaded ||
    typeof loaded !== "object" ||
    typeof (loaded as Partial<AcpxRuntimeModule>).createSharedAcpRuntime !== "function"
  ) {
    throw new BridgeError(
      "TARGET_UNAVAILABLE",
      `Loaded module "${explicitPath ?? "acpx/runtime"}" does not export createSharedAcpRuntime(). Upgrade acpx to >=0.23.0.`,
      ACPX_INSTALL_REMEDIATION,
    );
  }

  return loaded as AcpxRuntimeModule;
}
