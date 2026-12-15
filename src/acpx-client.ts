import { resolve } from "node:path";
import {
  loadAcpxRuntimeModule,
  type AcpxAgentRegistry,
  type AcpxModuleLoader,
  type AcpxRuntimeHandle,
  type AcpxRuntimeModule,
  type AcpxRuntimeTurn,
  type AcpxSessionWatchResult,
  type AcpxSharedRuntime,
} from "./acpx-loader.js";
import { BridgeError, type AcpxTargetConfig } from "./types.js";

export type AcpxTurnObservation =
  | { state: "running" }
  | { state: "completed"; replyText: string }
  | { state: "failed"; errorMessage: string }
  | { state: "cancelled" }
  | { state: "not_found" };

interface ActiveAcpxRun {
  runId: string;
  handle: AcpxRuntimeHandle;
  turn: AcpxRuntimeTurn;
  chunks: string[];
  state: "running" | "completed" | "failed" | "cancelled";
  replyText?: string;
  errorMessage?: string;
  done: Promise<void>;
}

function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const record = err as { name?: unknown; code?: unknown };
  return record.name === "AbortError" || record.code === "ABORT_ERR";
}

function extractTextFromAcpContent(content: unknown): string {
  if (!content) return "";
  if (Array.isArray(content)) {
    return content.map(extractTextFromAcpContent).join("");
  }
  if (typeof content !== "object") return "";
  const block = content as { type?: unknown; text?: unknown };
  return block.type === "text" && typeof block.text === "string" ? block.text : "";
}

/**
 * Extracts assistant output text from an ACP JSON-RPC `session/update` message replayed
 * through `acpx`'s shared session journal (`watchSession`). Deliberately ignores
 * `agent_thought_chunk`, tool calls, and non-message updates.
 */
export function extractTextFromAcpxWatchMessage(message: unknown): string {
  if (!message || typeof message !== "object") return "";
  const msg = message as { method?: unknown; params?: unknown };
  if (msg.method !== "session/update" || !msg.params || typeof msg.params !== "object") {
    return "";
  }
  const update = (msg.params as { update?: unknown }).update;
  if (!update || typeof update !== "object") return "";
  const typed = update as { sessionUpdate?: unknown; content?: unknown };
  if (typed.sessionUpdate !== "agent_message_chunk") {
    return "";
  }
  return extractTextFromAcpContent(typed.content);
}

export class AcpxSessionClient {
  private readonly target: AcpxTargetConfig;
  private readonly loader: AcpxModuleLoader;
  private modulePromise?: Promise<AcpxRuntimeModule>;
  private runtime?: AcpxSharedRuntime;
  private registry?: AcpxAgentRegistry;
  private readonly handles = new Map<string, AcpxRuntimeHandle>();
  private readonly configuredSessions = new Set<string>();
  private readonly runs = new Map<string, ActiveAcpxRun>();

  constructor(target: AcpxTargetConfig, loader: AcpxModuleLoader = loadAcpxRuntimeModule) {
    this.target = target;
    this.loader = loader;
  }

  private defaultCwd(): string {
    return resolve(this.target.cwd ?? process.cwd());
  }

  private async loadModule(): Promise<AcpxRuntimeModule> {
    if (!this.modulePromise) {
      this.modulePromise = this.loader(this.target.acpxRuntimePath, this.defaultCwd()).catch((err) => {
        this.modulePromise = undefined;
        throw err;
      });
    }
    return await this.modulePromise;
  }

  private buildRegistry(mod: AcpxRuntimeModule): AcpxAgentRegistry | undefined {
    if (!mod.createAgentRegistry) {
      return undefined;
    }
    if (this.target.command) {
      const override = this.target.args?.length
        ? [this.target.command, ...this.target.args]
        : this.target.command;
      return mod.createAgentRegistry({
        overrides: { [this.target.agent]: override },
      });
    }
    return mod.createAgentRegistry();
  }

  private async ensureRuntime(): Promise<AcpxSharedRuntime> {
    if (this.runtime) {
      return this.runtime;
    }
    const mod = await this.loadModule();
    this.registry = this.buildRegistry(mod);
    this.runtime = mod.createSharedAcpRuntime({
      cwd: this.defaultCwd(),
      ...(this.registry ? { agentRegistry: this.registry } : {}),
      permissionMode: this.target.permissionMode ?? "approve-all",
      ...(this.target.nonInteractivePermissions
        ? { nonInteractivePermissions: this.target.nonInteractivePermissions }
        : {}),
      ...(this.target.rpcTimeoutMs !== undefined ? { timeoutMs: this.target.rpcTimeoutMs } : {}),
      ...(this.target.ttlMs !== undefined ? { ttlMs: this.target.ttlMs } : {}),
    });
    return this.runtime;
  }

  async preflight(): Promise<{
    healthy: boolean;
    authReady: boolean;
    agentLabel: string;
    availableAgentIds: string[];
    remediation?: string;
  }> {
    const mod = await this.loadModule();
    const registry = this.buildRegistry(mod);
    const availableAgentIds = registry ? registry.list() : [this.target.agent];
    if (registry) {
      const resolved = registry.resolve(this.target.agent);
      const valid = Array.isArray(resolved) ? resolved.length > 0 : Boolean(resolved && resolved.trim());
      if (!valid) {
        return {
          healthy: false,
          authReady: false,
          agentLabel: this.target.agent,
          availableAgentIds,
          remediation: `acpx agent "${this.target.agent}" could not be resolved. Configure a known acpx agent or provide an explicit command override.`,
        };
      }
    }
    // Instantiate runtime eagerly so invalid runtime options surface during preflight.
    await this.ensureRuntime();
    return {
      healthy: true,
      authReady: true,
      agentLabel: this.target.agent,
      availableAgentIds: availableAgentIds.includes(this.target.agent)
        ? availableAgentIds
        : [this.target.agent, ...availableAgentIds],
    };
  }

  async ensureSession(params: {
    sessionKey: string;
    cwd?: string;
    resumeSessionId?: string;
  }): Promise<AcpxRuntimeHandle> {
    const runtime = await this.ensureRuntime();
    const cwd = resolve(params.cwd ?? this.defaultCwd());
    try {
      const handle = await runtime.ensureSession({
        sessionKey: params.sessionKey,
        agent: this.target.agent,
        mode: "persistent",
        cwd,
        ...(params.resumeSessionId ? { resumeSessionId: params.resumeSessionId } : {}),
      });
      this.handles.set(params.sessionKey, handle);
      if (!this.configuredSessions.has(params.sessionKey)) {
        if (this.target.modeId && runtime.setMode) {
          await runtime.setMode({ handle, mode: this.target.modeId });
        }
        if (this.target.model && runtime.setModel) {
          await runtime.setModel({ handle, model: this.target.model });
        }
        this.configuredSessions.add(params.sessionKey);
      }
      return handle;
    } catch (err) {
      throw this.wrapRuntimeError("ensureSession", err);
    }
  }

  async findSession(params: {
    sessionKey: string;
    cwd?: string;
  }): Promise<AcpxRuntimeHandle | undefined> {
    const cached = this.handles.get(params.sessionKey);
    if (cached) {
      return cached;
    }
    const runtime = await this.ensureRuntime();
    if (!runtime.findSession) {
      return undefined;
    }
    try {
      const found = await runtime.findSession({
        sessionKey: params.sessionKey,
        agent: this.target.agent,
        cwd: resolve(params.cwd ?? this.defaultCwd()),
      });
      if (found) {
        this.handles.set(params.sessionKey, found);
      }
      return found;
    } catch {
      return undefined;
    }
  }

  async startTurn(params: {
    handle: AcpxRuntimeHandle;
    runId: string;
    promptText: string;
  }): Promise<void> {
    const runtime = await this.ensureRuntime();
    let turn: AcpxRuntimeTurn;
    try {
      turn = runtime.startTurn({
        handle: params.handle,
        text: params.promptText,
        mode: "prompt",
        requestId: params.runId,
        ...(this.target.rpcTimeoutMs !== undefined ? { timeoutMs: this.target.rpcTimeoutMs } : {}),
      });
    } catch (err) {
      throw this.wrapRuntimeError("startTurn", err);
    }

    const chunks: string[] = [];
    const pumpEvents = (async () => {
      try {
        for await (const event of turn.events) {
          if (event.type === "text_delta" && event.stream !== "thought") {
            chunks.push(event.text);
          }
        }
      } catch {
        // Terminal status is owned canonically by `turn.result`.
      }
    })();

    let resolveDone!: () => void;
    const done = new Promise<void>((res) => {
      resolveDone = res;
    });

    const run: ActiveAcpxRun = {
      runId: params.runId,
      handle: params.handle,
      turn,
      chunks,
      state: "running",
      done,
    };
    this.runs.set(params.runId, run);

    void (async () => {
      try {
        const result = await turn.result;
        // Wait for the event stream to drain so trailing text_delta chunks are captured.
        await pumpEvents;
        if (result.status === "cancelled") {
          run.state = "cancelled";
        } else if (result.status === "failed") {
          run.state = "failed";
          run.errorMessage = result.error?.message ?? "acpx turn failed.";
        } else {
          const replyText = run.chunks.join("");
          if (!replyText.trim()) {
            run.state = "failed";
            run.errorMessage = "acpx prompt ended without a reply.";
          } else {
            run.state = "completed";
            run.replyText = replyText;
          }
        }
      } catch (err) {
        run.state = "failed";
        run.errorMessage = err instanceof Error ? err.message : String(err);
      } finally {
        resolveDone();
      }
    })();

    try {
      // Wait for the acpx queue owner to accept the prompt before recording dispatched state.
      await turn.promptStarted;
    } catch (err) {
      this.runs.delete(params.runId);
      throw this.wrapRuntimeError("startTurn.promptStarted", err);
    }
  }

  async waitTurnSlice(params: {
    sessionKey: string;
    cwd?: string;
    runId: string;
    sliceMs: number;
  }): Promise<AcpxTurnObservation> {
    const run = this.runs.get(params.runId);
    if (run) {
      if (run.state === "running") {
        await Promise.race([
          run.done,
          new Promise<void>((res) => setTimeout(res, Math.max(25, params.sliceMs))),
        ]);
      }
      if (run.state === "completed") {
        return { state: "completed", replyText: run.replyText ?? "" };
      }
      if (run.state === "failed") {
        return { state: "failed", errorMessage: run.errorMessage ?? "acpx turn failed." };
      }
      if (run.state === "cancelled") {
        return { state: "cancelled" };
      }
      return { state: "running" };
    }

    return await this.recoverTurnFromSharedJournal(params);
  }

  /**
   * Cross-restart recovery: reattaches passively to an in-flight or already-settled turn via
   * `acpx`'s shared session journal (`findSession` + `watchSession`) without re-sending prompts.
   */
  private async recoverTurnFromSharedJournal(params: {
    sessionKey: string;
    cwd?: string;
    runId: string;
    sliceMs: number;
  }): Promise<AcpxTurnObservation> {
    const runtime = await this.ensureRuntime();
    if (!runtime.watchSession) {
      return { state: "not_found" };
    }
    const handle = await this.findSession({ sessionKey: params.sessionKey, cwd: params.cwd });
    if (!handle) {
      return { state: "not_found" };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(50, params.sliceMs));
    let seenTurn = false;
    const chunks: string[] = [];
    let terminalResult: AcpxSessionWatchResult | undefined;

    try {
      for await (const event of runtime.watchSession({ handle, signal: controller.signal })) {
        if (event.requestId !== params.runId) {
          continue;
        }
        if (event.type === "turn_started") {
          seenTurn = true;
        } else if (event.type === "message") {
          seenTurn = true;
          const text = extractTextFromAcpxWatchMessage(event.message);
          if (text) {
            chunks.push(text);
          }
        } else if (event.type === "turn_result") {
          seenTurn = true;
          terminalResult = event.result;
          controller.abort();
          break;
        }
      }
    } catch (err) {
      if (!controller.signal.aborted && !isAbortError(err)) {
        return { state: "not_found" };
      }
    } finally {
      clearTimeout(timer);
    }

    if (terminalResult) {
      if (terminalResult.status === "cancelled") {
        return { state: "cancelled" };
      }
      if (terminalResult.status === "failed") {
        return {
          state: "failed",
          errorMessage: terminalResult.error?.message ?? "acpx turn failed.",
        };
      }
      const replyText = chunks.join("");
      if (!replyText.trim()) {
        return { state: "failed", errorMessage: "acpx prompt ended without a reply." };
      }
      return { state: "completed", replyText };
    }

    return seenTurn ? { state: "running" } : { state: "not_found" };
  }

  async cancelTurn(params: {
    sessionKey: string;
    cwd?: string;
    runId: string;
    reason?: string;
  }): Promise<boolean> {
    const run = this.runs.get(params.runId);
    if (run) {
      try {
        await run.turn.cancel({ reason: params.reason });
        return true;
      } catch {
        return false;
      }
    }

    const runtime = await this.ensureRuntime();
    const handle = await this.findSession({ sessionKey: params.sessionKey, cwd: params.cwd });
    if (!handle) {
      return false;
    }
    try {
      await runtime.cancel({ handle, reason: params.reason });
      return true;
    } catch {
      return false;
    }
  }

  async close(): Promise<void> {
    const runtime = this.runtime;
    this.runtime = undefined;
    this.registry = undefined;
    this.handles.clear();
    this.runs.clear();
    if (runtime?.shutdown) {
      await runtime.shutdown().catch(() => {});
    }
  }

  private wrapRuntimeError(operation: string, err: unknown): BridgeError {
    if (err instanceof BridgeError) {
      return err;
    }
    const message = err instanceof Error ? err.message : String(err);
    const code = (err as { code?: unknown } | undefined)?.code;
    if (typeof code === "string" && code.toUpperCase().includes("AUTH")) {
      return new BridgeError(
        "AUTH_LOGIN_REQUIRED",
        `acpx ${operation} failed authentication for agent "${this.target.agent}": ${message}`,
        `Authenticate "${this.target.agent}" before retrying the handoff.`,
      );
    }
    return new BridgeError(
      "TARGET_UNAVAILABLE",
      `acpx ${operation} failed for agent "${this.target.agent}": ${message}`,
    );
  }
}
