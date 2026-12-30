import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { terminateProcessTree } from "./process-spawn.js";
import type { ClaudeCliPermissionMode } from "./types.js";

const ownFile = fileURLToPath(import.meta.url);

export const MAX_CLAUDE_CLI_STREAM_LINE_BYTES = 16 * 1024 * 1024;

export interface ClaudeCliWorkerSpec {
  kind: "claude_cli_worker";
  version: 1;
  cliSessionId: string;
  turnNumber: number;
  executable: string;
  executableArgs?: string[];
  cwd: string;
  permissionMode: ClaudeCliPermissionMode;
  tools: string[];
  /** Artifact modes: `system/init` must report exactly `tools`. */
  attestTools?: true;
  maxReplyBytes?: number;
  model?: string;
  effort?: "low" | "medium" | "high" | "max";
  safeMode: boolean;
  strictMcpConfig: boolean;
  disableSlashCommands: boolean;
  workerStatus: "queued" | "running" | "completed" | "failed" | "stopped";
  workerPid?: number;
  childPid?: number;
  queuedAt: number;
  heartbeatAt: number;
  verifiedInit?: boolean;
  toolsAttested?: boolean;
  verifiedTerminal?: boolean;
  replyText?: string;
  errorText?: string;
  permissionDenials?: string[];
}

export function parseClaudeCliWorkerSpec(raw?: string): ClaudeCliWorkerSpec | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<ClaudeCliWorkerSpec>;
    if (
      parsed &&
      parsed.kind === "claude_cli_worker" &&
      parsed.version === 1 &&
      typeof parsed.cliSessionId === "string" &&
      typeof parsed.executable === "string" &&
      typeof parsed.cwd === "string" &&
      (parsed.permissionMode === "bypassPermissions" || parsed.permissionMode === "acceptEdits") &&
      (parsed.attestTools !== true || Array.isArray(parsed.tools))
    ) {
      return parsed as ClaudeCliWorkerSpec;
    }
  } catch {
    // Not a claude_cli_worker record.
  }
  return undefined;
}

/**
 * Splits stdout on "\n" bytes only. Node's readline also breaks lines at U+2028 and U+2029, which
 * are legal unescaped inside a JSON string.
 */
export class StreamLineSplitter {
  private pending: Buffer[] = [];
  private pendingBytes = 0;
  private overflowed = false;

  constructor(
    private readonly onLine: (line: string) => void,
    private readonly onOverflow: () => void,
    private readonly maxLineBytes = MAX_CLAUDE_CLI_STREAM_LINE_BYTES,
  ) {}

  push(chunk: Buffer): void {
    let start = 0;
    while (!this.overflowed) {
      const newline = chunk.indexOf(0x0a, start);
      const part = chunk.subarray(start, newline < 0 ? chunk.length : newline);
      this.pendingBytes += part.length;
      if (this.pendingBytes > this.maxLineBytes) {
        this.overflowed = true;
        this.pending = [];
        this.onOverflow();
        return;
      }
      if (part.length > 0) this.pending.push(part);
      if (newline < 0) return;
      this.flush();
      start = newline + 1;
    }
  }

  /** Emits an unterminated last line. */
  flush(): void {
    if (this.overflowed || this.pendingBytes === 0) return;
    const line = Buffer.concat(this.pending, this.pendingBytes).toString("utf8");
    this.pending = [];
    this.pendingBytes = 0;
    this.onLine(line);
  }
}

function toolProfile(tools: readonly unknown[]): string {
  return JSON.stringify([...new Set(tools)].sort());
}

export function buildClaudeCliArgs(spec: ClaudeCliWorkerSpec): string[] {
  const args: string[] = [
    ...(spec.executableArgs ?? []),
    "--print",
    "--verbose",
    "--output-format",
    "stream-json",
  ];
  if (spec.safeMode) args.push("--safe-mode");
  if (spec.strictMcpConfig) args.push("--strict-mcp-config");
  if (spec.disableSlashCommands) args.push("--disable-slash-commands");
  if (spec.permissionMode === "acceptEdits") args.push("--restricted");
  args.push("--permission-mode", spec.permissionMode);
  args.push("--permission-prompts", "none");
  args.push("--tools", spec.tools.join(","));
  if (spec.model) args.push("--model", spec.model);
  if (spec.effort) args.push("--effort", spec.effort);
  args.push(spec.turnNumber === 1 ? "--session-id" : "--resume", spec.cliSessionId);
  return args;
}

function openWorkerDb(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath, { timeout: 5_000 });
  db.exec("PRAGMA busy_timeout = 5000;");
  return db;
}

function readTurnState(
  db: DatabaseSync,
  handoffId: string,
  turnId: string,
): { lifecycleStatus: string; promptText: string; spec: ClaudeCliWorkerSpec } | undefined {
  const row = db
    .prepare(
      `SELECT s.lifecycle_status, t.prompt_text, t.create_params_json
       FROM handoff_turns t
       JOIN handoff_sessions s ON s.handoff_id = t.handoff_id
       WHERE t.turn_id = ? AND t.handoff_id = ?`,
    )
    .get(turnId, handoffId) as
    | { lifecycle_status?: string; prompt_text?: string; create_params_json?: string }
    | undefined;
  if (!row || typeof row.prompt_text !== "string") return undefined;
  const spec = parseClaudeCliWorkerSpec(row.create_params_json);
  if (!spec) return undefined;
  return {
    lifecycleStatus: String(row.lifecycle_status ?? "running"),
    promptText: row.prompt_text,
    spec,
  };
}

function saveSpec(db: DatabaseSync, handoffId: string, turnId: string, spec: ClaudeCliWorkerSpec): void {
  const nowIso = new Date().toISOString();
  db.prepare(
    `UPDATE handoff_turns
     SET create_params_json = ?, updated_at = ?
     WHERE turn_id = ? AND handoff_id = ?`,
  ).run(JSON.stringify(spec), nowIso, turnId, handoffId);
}

export async function runClaudeCliWorker(dbPath: string, handoffId: string, turnId: string): Promise<void> {
  const db = openWorkerDb(dbPath);
  let spec: ClaudeCliWorkerSpec | undefined;
  try {
    let promptText = "";
    let claimed = false;
    db.exec("BEGIN IMMEDIATE");
    try {
      const current = readTurnState(db, handoffId, turnId);
      if (!current) {
        db.exec("ROLLBACK");
        return;
      }
      spec = current.spec;
      if (spec.workerStatus !== "queued") {
        db.exec("ROLLBACK");
        return;
      }
      if (current.lifecycleStatus === "aborted") {
        spec = { ...spec, workerStatus: "stopped", heartbeatAt: Date.now() };
        saveSpec(db, handoffId, turnId, spec);
        db.exec("COMMIT");
        return;
      }
      spec = {
        ...spec,
        workerStatus: "running",
        workerPid: process.pid,
        heartbeatAt: Date.now(),
      };
      saveSpec(db, handoffId, turnId, spec);
      promptText = current.promptText;
      claimed = true;
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }

    if (!claimed || !spec) return;

    const cliArgs = buildClaudeCliArgs(spec);
    const proc = spawn(spec.executable, cliArgs, {
      cwd: spec.cwd,
      windowsHide: true,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });
    if (proc.pid) {
      spec = { ...spec, childPid: proc.pid, heartbeatAt: Date.now() };
      saveSpec(db, handoffId, turnId, spec);
    }

    // Close the tiny race window where abortTurn ran between claim and child spawn.
    const postSpawnRow = db
      .prepare("SELECT lifecycle_status FROM handoff_sessions WHERE handoff_id = ?")
      .get(handoffId) as { lifecycle_status?: string } | undefined;
    if (postSpawnRow?.lifecycle_status === "aborted") {
      await terminateProcessTree(proc);
      spec = { ...spec, workerStatus: "stopped", heartbeatAt: Date.now() };
      saveSpec(db, handoffId, turnId, spec);
      return;
    }

    let modeVerified = false;
    let verifiedTerminal = false;
    let replyText: string | undefined;
    let errorText = "";
    let stderrTail = "";
    let permissionDenials: string[] = [];
    let stopped = false;
    let toolsAttested = false;
    let contractBroken = false;
    const breakContract = (reason: string) => {
      contractBroken = true;
      errorText = reason;
      void terminateProcessTree(proc);
    };

    const exitPromise = new Promise<number | null>((resolveExit, rejectExit) => {
      proc.once("error", rejectExit);
      proc.once("close", resolveExit);
    });

    const lines = new StreamLineSplitter((line) => {
      if (contractBroken) return;
      let event: Record<string, unknown>;
      try {
        const parsed = JSON.parse(line);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
        event = parsed as Record<string, unknown>;
      } catch {
        return;
      }
      if (event.type === "system" && event.subtype === "init") {
        modeVerified =
          event.session_id === spec!.cliSessionId && event.permissionMode === spec!.permissionMode;
        if (!modeVerified) {
          breakContract("Claude session ID or effective permission mode did not match the configured target.");
          return;
        }
        if (spec!.attestTools) {
          toolsAttested =
            Array.isArray(event.tools) && toolProfile(event.tools) === toolProfile(spec!.tools);
          if (!toolsAttested) {
            modeVerified = false;
            const actual = Array.isArray(event.tools) ? toolProfile(event.tools).slice(0, 500) : "no tool list";
            breakContract(`Tools attestation mismatch: expected ${toolProfile(spec!.tools)}, but Claude started with ${actual}.`);
            return;
          }
        }
      }
      if (event.type === "result" && event.session_id === spec!.cliSessionId) {
        verifiedTerminal = modeVerified;
        const denials = Array.isArray(event.permission_denials)
          ? event.permission_denials.map((entry) => {
              const rec =
                entry && typeof entry === "object" ? (entry as Record<string, unknown>) : null;
              return typeof rec?.tool_name === "string" ? rec.tool_name : "unknown";
            })
          : [];
        if (denials.length > 0) {
          permissionDenials = denials;
        }
        if (event.is_error === true || event.subtype !== "success") {
          const errs = Array.isArray(event.errors) ? event.errors.map(String).join(" ") : "";
          errorText = String(event.result || errs || event.subtype || "Claude CLI turn failed.");
        } else if (denials.length > 0) {
          errorText = `Claude denied tools: ${denials.join(", ")}`;
        }
        if (typeof event.result === "string") {
          if (spec!.maxReplyBytes && Buffer.byteLength(event.result, "utf8") > spec!.maxReplyBytes) {
            breakContract(`Claude's reply exceeded the ${spec!.maxReplyBytes}-byte limit for this mode.`);
            return;
          }
          replyText = event.result;
        }
      }
    }, () => breakContract(`Claude wrote a stream line longer than ${MAX_CLAUDE_CLI_STREAM_LINE_BYTES} bytes.`));
    proc.stdout.on("data", (chunk: Buffer) => lines.push(chunk));
    proc.stdout.once("end", () => lines.flush());

    proc.stderr.on("data", (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString("utf8")).slice(-4_096);
    });
    proc.stdin.on("error", () => {
      // Early child exit is diagnosed via exit/error below.
    });
    proc.stdin.end(promptText);

    const heartbeat = setInterval(() => {
      try {
        const stateRow = db
          .prepare("SELECT lifecycle_status FROM handoff_sessions WHERE handoff_id = ?")
          .get(handoffId) as { lifecycle_status?: string } | undefined;
        if (!stopped && stateRow?.lifecycle_status === "aborted") {
          stopped = true;
          void terminateProcessTree(proc);
        }
        if (spec) {
          spec = { ...spec, heartbeatAt: Date.now() };
          saveSpec(db, handoffId, turnId, spec);
        }
      } catch {
        // Ignore transient SQLite busy errors on heartbeat tick.
      }
    }, 250);
    heartbeat.unref?.();

    try {
      const exitCode = await exitPromise;
      if (!errorText && (exitCode !== 0 || !modeVerified || !replyText?.trim())) {
        errorText =
          stderrTail.trim() || `Missing verified Claude response (exit ${exitCode ?? "null"}).`;
      }
      const finalStatus: ClaudeCliWorkerSpec["workerStatus"] = stopped
        ? "stopped"
        : errorText
          ? "failed"
          : "completed";
      spec = {
        ...spec,
        workerStatus: finalStatus,
        heartbeatAt: Date.now(),
        verifiedInit: modeVerified,
        verifiedTerminal,
        ...(spec.attestTools ? { toolsAttested } : {}),
        ...(replyText !== undefined ? { replyText } : {}),
        ...(errorText ? { errorText } : {}),
        ...(permissionDenials.length > 0 ? { permissionDenials } : {}),
      };
      saveSpec(db, handoffId, turnId, spec);
    } finally {
      clearInterval(heartbeat);
    }
  } catch (err) {
    if (spec) {
      try {
        saveSpec(db, handoffId, turnId, {
          ...spec,
          workerStatus: "failed",
          heartbeatAt: Date.now(),
          errorText: err instanceof Error ? err.message : String(err),
        });
      } catch {
        // Ignore secondary write error if DB closed.
      }
    }
  } finally {
    db.close();
  }
}

function isDirectEntry(): boolean {
  const arg = process.argv[1];
  if (!arg) return false;
  try {
    const lhs = realpathSync.native(arg);
    const rhs = realpathSync.native(ownFile);
    return process.platform === "win32" ? lhs.toLowerCase() === rhs.toLowerCase() : lhs === rhs;
  } catch {
    const lhs = resolve(arg);
    return process.platform === "win32" ? lhs.toLowerCase() === ownFile.toLowerCase() : lhs === ownFile;
  }
}

if (isDirectEntry()) {
  const [dbPath, handoffId, turnId] = process.argv.slice(2);
  if (dbPath && handoffId && turnId) {
    void runClaudeCliWorker(dbPath, handoffId, turnId).catch(() => {
      process.exitCode = 1;
    });
  } else {
    process.exitCode = 1;
  }
}
