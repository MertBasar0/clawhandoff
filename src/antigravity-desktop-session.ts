import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  cpSync,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { sameCanonicalPath } from "./claude-design-paths.js";
import type { ExistingSessionSelector } from "./claude-design-types.js";
import {
  BridgeError,
  type AntigravityDesktopObservedResult,
  type AntigravityDesktopTargetConfig,
  type AntigravitySessionSummary,
} from "./types.js";

export const DEFAULT_ANTIGRAVITY_SIDECAR_ID = "clawhandoff-antigravity/bridge";
export const DEFAULT_ANTIGRAVITY_STALE_HEARTBEAT_MS = 20_000;
export const DEFAULT_ANTIGRAVITY_WAKE_GRACE_MS = 8_000;
export const DEFAULT_ANTIGRAVITY_SENDER_TIMEOUT_MS = 20_000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_TRANSCRIPT_APPEND_BYTES = 16 * 1024 * 1024;
const LOW_PRIORITY_RESTART_NOTICE =
  "[Notice] All your subagents and background tasks have been stopped due to server restart.";

export interface AntigravitySidecarHealth {
  healthy: boolean;
  sidecarId: string;
  sidecarDataDir: string;
  pid?: number;
  platform?: string;
  updatedAtMs?: number;
  ageMs?: number;
  agentApiAvailable?: boolean;
  reason?: string;
  remediation?: string;
}

export interface AntigravityTranscriptBaseline {
  transcriptPath: string;
  byteOffset: number;
  nextStepIndex: number;
}

export interface AntigravityTurnDispatchRecord {
  kind: "antigravity_desktop_turn";
  dispatchId: string;
  conversationId: string;
  projectId: string;
  title: string;
  sidecarId: string;
  promptSha256: string;
  baseline: AntigravityTranscriptBaseline;
  queuedAtMs?: number;
  attemptedAtMs?: number;
  returnedAtMs?: number;
  pinnedMessageId?: string;
  pinnedMessageTimestamp?: string;
}

export interface AntigravitySidecarResultFile {
  schemaVersion: 1;
  dispatchId: string;
  conversationId?: string;
  sidecarId?: string;
  status:
    | "ok"
    | "send_failed"
    | "expired_before_send"
    | "agentapi_unavailable"
    | "invalid_request"
    | "uncertain_after_claim";
  sent?: boolean;
  attemptedAtMs: number;
  returnedAtMs: number;
  exitCode?: number | null;
  signal?: string | null;
  spawnError?: string;
  stderr?: string;
  error?: string;
  workerPid?: number;
}

export interface AntigravityMailboxSnapshot {
  state: "not_observed" | "pending_undelivered" | "read";
  messageId?: string;
  messageTimestamp?: string;
  messageAtMs?: number;
}

export type AntigravityTranscriptObservation =
  | { status: "awaiting_turn_start" }
  | {
      status: "in_progress";
      startStepIndex: number;
      currentStepIndex: number;
      toolsUsedCount: number;
      model?: string;
    }
  | {
      status: "completed";
      replyText: string;
      startStepIndex: number;
      endStepIndex: number;
      toolsUsedCount: number;
      model?: string;
    };

export function sha256Utf8(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function resolveAntigravityAppDir(target: Pick<AntigravityDesktopTargetConfig, "antigravityDir">): string {
  return target.antigravityDir
    ? resolve(target.antigravityDir)
    : join(homedir(), ".gemini", "antigravity");
}

export function resolveAntigravitySidecarId(target: Pick<AntigravityDesktopTargetConfig, "sidecarId">): string {
  return (target.sidecarId ?? DEFAULT_ANTIGRAVITY_SIDECAR_ID).trim();
}

export function resolveAntigravitySidecarDataDir(
  target: Pick<AntigravityDesktopTargetConfig, "antigravityDir" | "sidecarId" | "sidecarDataDir">,
): string {
  if (target.sidecarDataDir) {
    return resolve(target.sidecarDataDir);
  }
  const appDir = resolveAntigravityAppDir(target);
  const segments = resolveAntigravitySidecarId(target).split("/").filter(Boolean);
  return join(appDir, "sidecar_data", ...segments, "data");
}

function isProcessDeadOnCurrentOs(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ESRCH";
  }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function writeAtomicJsonFile(filePath: string, payload: unknown): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = join(dir, `.tmp-${process.pid}-${randomUUID()}.json`);
  const bytes = Buffer.from(JSON.stringify(payload, null, 2) + "\n", "utf8");
  const fd = openSync(tmpPath, "wx", 0o600);
  try {
    writeFileSync(fd, bytes);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }

  let lastErr: unknown;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      renameSync(tmpPath, filePath);
      return;
    } catch (err) {
      lastErr = err;
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if ((code === "EPERM" || code === "EACCES" || code === "EBUSY") && attempt < 5) {
        sleepSync(25 * (attempt + 1));
        continue;
      }
      break;
    }
  }
  try {
    unlinkSync(tmpPath);
  } catch {
    // Ignore cleanup errors.
  }
  throw lastErr;
}

export function bundledAntigravityPluginSourceDir(): string {
  return join(dirname(fileURLToPath(import.meta.url)), "..", "plugins", "clawhandoff-antigravity");
}

export function installAntigravityCompanionPlugin(options?: {
  sourcePluginDir?: string;
  targetPluginsDir?: string;
}): {
  pluginName: string;
  pluginDir: string;
  sidecarId: string;
  customizationUrl: string;
} {
  const sourceDir = options?.sourcePluginDir
    ? resolve(options.sourcePluginDir)
    : bundledAntigravityPluginSourceDir();
  if (!existsSync(join(sourceDir, "plugin.json"))) {
    throw new BridgeError(
      "INVALID_INPUT",
      `Bundled Antigravity companion plugin not found at "${sourceDir}".`,
    );
  }
  const pluginsRoot = options?.targetPluginsDir
    ? resolve(options.targetPluginsDir)
    : join(homedir(), ".gemini", "config", "plugins");
  const destDir = join(pluginsRoot, "clawhandoff-antigravity");
  mkdirSync(pluginsRoot, { recursive: true });
  cpSync(sourceDir, destDir, { recursive: true, force: true });
  return {
    pluginName: "clawhandoff-antigravity",
    pluginDir: destDir,
    sidecarId: DEFAULT_ANTIGRAVITY_SIDECAR_ID,
    customizationUrl: "customization://clawhandoff-antigravity",
  };
}

export function inspectAntigravitySidecarHealth(
  target: Pick<
    AntigravityDesktopTargetConfig,
    "antigravityDir" | "sidecarId" | "sidecarDataDir" | "staleHeartbeatMs"
  >,
  nowMs = Date.now(),
): AntigravitySidecarHealth {
  const sidecarId = resolveAntigravitySidecarId(target);
  const sidecarDataDir = resolveAntigravitySidecarDataDir(target);
  const heartbeatPath = join(sidecarDataDir, "heartbeat.json");
  const staleLimitMs = target.staleHeartbeatMs ?? DEFAULT_ANTIGRAVITY_STALE_HEARTBEAT_MS;
  const installHint =
    "Run `clawhandoff antigravity-plugin install`, then ensure `clawhandoff-antigravity` (`customization://clawhandoff-antigravity`) is enabled in Antigravity Desktop App so its `bridge` sidecar is running.";

  if (!existsSync(heartbeatPath)) {
    return {
      healthy: false,
      sidecarId,
      sidecarDataDir,
      reason: `Antigravity bridge sidecar "${sidecarId}" heartbeat file was not found.`,
      remediation: installHint,
    };
  }

  let parsed: Record<string, unknown>;
  try {
    const st = lstatSync(heartbeatPath);
    if (!st.isFile() || st.isSymbolicLink() || st.size > 32_768) {
      throw new Error("Invalid heartbeat file.");
    }
    parsed = JSON.parse(readFileSync(heartbeatPath, "utf8")) as Record<string, unknown>;
  } catch (err) {
    return {
      healthy: false,
      sidecarId,
      sidecarDataDir,
      reason: `Failed to read Antigravity sidecar heartbeat: ${err instanceof Error ? err.message : String(err)}`,
      remediation: installHint,
    };
  }

  const pid = typeof parsed.pid === "number" ? parsed.pid : undefined;
  const platform = typeof parsed.platform === "string" ? parsed.platform : undefined;
  const updatedAtMs = typeof parsed.updatedAtMs === "number" ? parsed.updatedAtMs : undefined;
  const agentApiAvailable = parsed.agentApiAvailable === true;

  if (parsed.schemaVersion !== 1 || updatedAtMs === undefined || !Number.isFinite(updatedAtMs)) {
    return {
      healthy: false,
      sidecarId,
      sidecarDataDir,
      pid,
      platform,
      reason: `Antigravity sidecar "${sidecarId}" heartbeat has an unrecognized schema.`,
      remediation: installHint,
    };
  }

  const ageMs = Math.max(0, nowMs - updatedAtMs);
  if (ageMs > staleLimitMs) {
    return {
      healthy: false,
      sidecarId,
      sidecarDataDir,
      pid,
      platform,
      updatedAtMs,
      ageMs,
      agentApiAvailable,
      reason: `Antigravity sidecar "${sidecarId}" heartbeat is stale (${ageMs} ms > ${staleLimitMs} ms).`,
      remediation:
        "Ensure Antigravity Desktop App is running and `clawhandoff-antigravity` (`customization://clawhandoff-antigravity`) is enabled.",
    };
  }

  if (pid !== undefined && platform === process.platform && isProcessDeadOnCurrentOs(pid)) {
    return {
      healthy: false,
      sidecarId,
      sidecarDataDir,
      pid,
      platform,
      updatedAtMs,
      ageMs,
      agentApiAvailable,
      reason: `Antigravity sidecar "${sidecarId}" process (PID ${pid}) is no longer running.`,
      remediation:
        "Ensure Antigravity Desktop App is open so it restarts the `clawhandoff-antigravity/bridge` sidecar.",
    };
  }

  if (!agentApiAvailable) {
    return {
      healthy: false,
      sidecarId,
      sidecarDataDir,
      pid,
      platform,
      updatedAtMs,
      ageMs,
      agentApiAvailable: false,
      reason: `Antigravity sidecar "${sidecarId}" is running, but agentapi was not found on its PATH.`,
      remediation:
        "Verify the sidecar was launched by Antigravity Desktop App (not manually outside Antigravity) and that `~/.gemini/antigravity/bin/agentapi` exists.",
    };
  }

  return {
    healthy: true,
    sidecarId,
    sidecarDataDir,
    pid,
    platform,
    updatedAtMs,
    ageMs,
    agentApiAvailable: true,
  };
}

export function decodeWorkspaceFileUri(uri: string): string[] {
  try {
    const parsed = new URL(uri);
    if (parsed.protocol !== "file:") return [];
    const decodedPath = decodeURIComponent(parsed.pathname);
    const winDriveMatch = /^\/([A-Za-z]):(\/.*)?$/.exec(decodedPath);
    if (winDriveMatch) {
      const driveUpper = winDriveMatch[1]!.toUpperCase();
      const driveLower = winDriveMatch[1]!.toLowerCase();
      const rest = winDriveMatch[2] ?? "/";
      const winPath = `${driveUpper}:${rest.replace(/\//g, "\\")}`;
      if (process.platform === "win32") {
        return [winPath];
      }
      const wslPath = `/mnt/${driveLower}${rest === "/" ? "" : rest.replace(/\/+$/, "")}` || `/mnt/${driveLower}`;
      return [wslPath, winPath];
    }
    return [fileURLToPath(parsed)];
  } catch {
    return [];
  }
}

function parseWorkspaceUrisColumn(raw: unknown): { workspaceUris: string[]; workspacePaths: string[] } {
  if (typeof raw !== "string" || !raw.trim()) {
    return { workspaceUris: [], workspacePaths: [] };
  }
  try {
    const arr = JSON.parse(raw) as unknown;
    if (!Array.isArray(arr)) return { workspaceUris: [], workspacePaths: [] };
    const workspaceUris = arr.filter((item): item is string => typeof item === "string" && item.length > 0);
    const workspacePaths: string[] = [];
    for (const uri of workspaceUris) {
      for (const decoded of decodeWorkspaceFileUri(uri)) {
        if (!workspacePaths.includes(decoded)) {
          workspacePaths.push(decoded);
        }
      }
    }
    return { workspaceUris, workspacePaths };
  } catch {
    return { workspaceUris: [], workspacePaths: [] };
  }
}

export function locateAntigravityTranscriptPath(appDir: string, conversationId: string): string | undefined {
  const logsDir = join(appDir, "brain", conversationId, ".system_generated", "logs");
  const fullPath = join(logsDir, "transcript_full.jsonl");
  if (existsSync(fullPath)) return fullPath;
  const compactPath = join(logsDir, "transcript.jsonl");
  if (existsSync(compactPath)) return compactPath;
  return undefined;
}

export function countPendingUndeliveredMessages(appDir: string, conversationId: string): number {
  const messagesDir = join(appDir, "brain", conversationId, ".system_generated", "messages");
  const undeliveredDir = join(messagesDir, "undelivered");
  if (!existsSync(undeliveredDir)) return 0;

  let readMap: Record<string, unknown> = {};
  const readJsonPath = join(messagesDir, "read.json");
  if (existsSync(readJsonPath)) {
    try {
      const parsed = JSON.parse(readFileSync(readJsonPath, "utf8")) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        readMap = parsed as Record<string, unknown>;
      }
    } catch {
      // Treat unreadable read.json conservatively.
    }
  }

  let entries: string[] = [];
  try {
    entries = readdirSync(undeliveredDir);
  } catch {
    return 0;
  }

  let count = 0;
  for (const name of entries) {
    if (!UUID_RE.test(name)) continue;
    if (readMap[name] === true) continue;
    const msgFile = join(messagesDir, `${name}.json`);
    if (existsSync(msgFile)) {
      try {
        const msg = JSON.parse(readFileSync(msgFile, "utf8")) as Record<string, unknown>;
        if (
          msg.priority === "MESSAGE_PRIORITY_LOW" &&
          msg.hideFromUser === true &&
          typeof msg.content === "string" &&
          msg.content.startsWith(LOW_PRIORITY_RESTART_NOTICE)
        ) {
          continue;
        }
      } catch {
        // Count unreadable message files conservatively.
      }
    }
    count += 1;
  }
  return count;
}

interface RawSummaryRow {
  conversation_id: string;
  title: string;
  step_count: number;
  last_modified_time: string;
  workspace_uris: string;
  status: string;
  project_id: string;
  parent_conversation_id: string;
  nesting_depth: number;
  not_fully_idle: number;
  killed: number;
}

function querySummaryRows(appDir: string, allowedIds: readonly string[]): Map<string, RawSummaryRow> {
  const indexPath = join(appDir, "conversation_summaries.db");
  const out = new Map<string, RawSummaryRow>();
  if (!existsSync(indexPath) || allowedIds.length === 0) {
    return out;
  }
  const normalizedIds = [...new Set(allowedIds.map((id) => id.trim().toLowerCase()).filter((id) => UUID_RE.test(id)))];
  if (normalizedIds.length === 0) return out;

  const db = new DatabaseSync(indexPath, { readOnly: true });
  try {
    db.exec("PRAGMA query_only = ON;");
    const placeholders = normalizedIds.map(() => "?").join(", ");
    const rows = db
      .prepare(
        `SELECT conversation_id, title, step_count, last_modified_time, workspace_uris,
                status, project_id, parent_conversation_id, nesting_depth, not_fully_idle, killed
         FROM conversation_summaries
         WHERE lower(conversation_id) IN (${placeholders})`,
      )
      .all(...normalizedIds) as unknown as RawSummaryRow[];
    for (const row of rows) {
      if (typeof row.conversation_id === "string") {
        out.set(row.conversation_id.toLowerCase(), row);
      }
    }
  } finally {
    db.close();
  }
  return out;
}

function workspaceMatchesAllowlist(
  workspacePaths: readonly string[],
  allowedWorkspaces?: readonly string[],
): boolean {
  if (!allowedWorkspaces || allowedWorkspaces.length === 0) return true;
  if (workspacePaths.length === 0) return false;
  return workspacePaths.some((ws) =>
    allowedWorkspaces.some((allowed) => sameCanonicalPath(ws, allowed)),
  );
}

export function listAntigravityDesktopSessions(
  target: AntigravityDesktopTargetConfig,
  filter?: { title?: string },
): AntigravitySessionSummary[] {
  const appDir = resolveAntigravityAppDir(target);
  const sidecarHealth = inspectAntigravitySidecarHealth(target);
  const allowedNormalized = [
    ...new Set(target.allowedConversationIds.map((id) => id.trim().toLowerCase())),
  ];
  const rowsById = querySummaryRows(appDir, allowedNormalized);

  const titleCounts = new Map<string, number>();
  for (const id of allowedNormalized) {
    const row = rowsById.get(id);
    if (!row) continue;
    const cleanTitle = String(row.title ?? "").trim();
    if (cleanTitle) {
      titleCounts.set(cleanTitle, (titleCounts.get(cleanTitle) ?? 0) + 1);
    }
  }

  const summaries: AntigravitySessionSummary[] = [];
  for (const id of allowedNormalized) {
    const row = rowsById.get(id);
    if (!row) continue;

    const conversationId = String(row.conversation_id);
    const title = String(row.title ?? "").trim() || `(untitled ${conversationId.slice(0, 8)})`;
    if (filter?.title && title.toLowerCase() !== filter.title.trim().toLowerCase()) {
      continue;
    }

    const { workspaceUris, workspacePaths } = parseWorkspaceUrisColumn(row.workspace_uris);
    const cwd = workspacePaths[0] ?? "";
    const rawStatus = String(row.status ?? "");
    const killed = Number(row.killed ?? 0) !== 0;
    const nestingDepth = Number(row.nesting_depth ?? 0);
    const parentId = String(row.parent_conversation_id ?? "").trim();
    const isSubagent = nestingDepth !== 0 || parentId.length > 0;
    const isIdle = !killed && !isSubagent && rawStatus === "CASCADE_RUN_STATUS_IDLE" && Number(row.not_fully_idle ?? 0) === 0;
    const isBusy = !killed && !isSubagent && (rawStatus === "CASCADE_RUN_STATUS_RUNNING" || Number(row.not_fully_idle ?? 0) !== 0);
    const liveStatus: "idle" | "busy" | "offline" = isIdle ? "idle" : isBusy ? "busy" : "offline";
    const transcriptPath = locateAntigravityTranscriptPath(appDir, conversationId);
    const pendingUndeliveredCount = countPendingUndeliveredMessages(appDir, conversationId);
    const collisionCount = titleCounts.get(String(row.title ?? "").trim()) ?? 1;

    let sendBlockedReason: string | undefined;
    if (killed) {
      sendBlockedReason = "Conversation is marked killed.";
    } else if (isSubagent) {
      sendBlockedReason = "Conversation is a child subagent, not a top-level desktop conversation.";
    } else if (!transcriptPath) {
      sendBlockedReason = "Conversation transcript file not found on disk.";
    } else if (!workspaceMatchesAllowlist(workspacePaths, target.allowedWorkspaces)) {
      sendBlockedReason = `Conversation workspace (${cwd || "none"}) is outside allowedWorkspaces.`;
    } else if (liveStatus === "busy") {
      sendBlockedReason = "Conversation is currently running an active turn.";
    } else if (liveStatus !== "idle") {
      sendBlockedReason = `Conversation status is "${rawStatus || "offline"}" (expected CASCADE_RUN_STATUS_IDLE).`;
    } else if (pendingUndeliveredCount > 0) {
      sendBlockedReason =
        `Conversation has ${pendingUndeliveredCount} unprocessed undelivered mailbox message(s) while idle ` +
        "(send one short wake message in the Antigravity Desktop tab to clear stalled state).";
    } else if (!sidecarHealth.healthy) {
      sendBlockedReason = sidecarHealth.reason ?? "Antigravity bridge sidecar is not healthy.";
    }

    summaries.push({
      provider: "antigravity",
      sessionId: conversationId,
      conversationId,
      projectId: String(row.project_id ?? ""),
      title,
      cwd,
      workspacePaths,
      workspaceUris,
      live: !killed && !isSubagent && Boolean(transcriptPath),
      liveStatus,
      rawStatus,
      stepCount: Number(row.step_count ?? 0),
      pendingUndeliveredCount,
      lastModifiedTime: String(row.last_modified_time ?? ""),
      titleUnique: collisionCount <= 1,
      titleCollisionCount: collisionCount,
      revision: `${Number(row.step_count ?? 0)}:${String(row.last_modified_time ?? "")}:${rawStatus}`,
      sidecarHealthy: sidecarHealth.healthy,
      canSend: sendBlockedReason === undefined,
      ...(sendBlockedReason ? { sendBlockedReason } : {}),
    });
  }

  return summaries;
}

export function readAntigravityDesktopSession(
  target: AntigravityDesktopTargetConfig,
  selector: ExistingSessionSelector,
): {
  summary: AntigravitySessionSummary;
  transcriptPath?: string;
} {
  if (selector.cliSessionId && !selector.sessionId) {
    throw new BridgeError(
      "INVALID_INPUT",
      "Antigravity desktop sessions use sessionId (conversation UUID) or title, not cliSessionId.",
    );
  }
  const all = listAntigravityDesktopSessions(target);
  let matches = all;

  if (selector.sessionId) {
    const wanted = selector.sessionId.trim().toLowerCase();
    matches = matches.filter((s) => s.conversationId.toLowerCase() === wanted);
    if (matches.length === 0) {
      throw new BridgeError(
        "TARGET_UNAVAILABLE",
        `Antigravity conversation "${selector.sessionId}" is either not in allowedConversationIds or not present in conversation_summaries.db.`,
      );
    }
  }

  if (selector.title) {
    const wantedTitle = selector.title.trim().toLowerCase();
    matches = matches.filter((s) => s.title.toLowerCase() === wantedTitle);
    if (matches.length === 0) {
      throw new BridgeError(
        "TARGET_UNAVAILABLE",
        `No allowlisted Antigravity conversation matched title "${selector.title}".`,
      );
    }
    if (!selector.sessionId && matches.length > 1) {
      throw new BridgeError(
        "INVALID_CONTRACT_CONFLICT",
        `Ambiguous Antigravity conversation title "${selector.title}" matched ${matches.length} allowlisted conversations (${matches.map((m) => m.conversationId).join(", ")}). Disambiguate with existingSession.sessionId.`,
      );
    }
  }

  const chosen = matches[0];
  if (!chosen) {
    throw new BridgeError(
      "TARGET_UNAVAILABLE",
      "No matching allowlisted Antigravity desktop conversation found.",
    );
  }

  if (selector.expectedCwd) {
    const matchesCwd = chosen.workspacePaths.some((ws) => sameCanonicalPath(ws, selector.expectedCwd!));
    if (!matchesCwd) {
      throw new BridgeError(
        "INVALID_CONTRACT_CONFLICT",
        `Antigravity conversation "${chosen.title}" (${chosen.conversationId}) workspace (${chosen.cwd || "none"}) does not match expectedCwd "${selector.expectedCwd}".`,
      );
    }
  }

  if (selector.expectedRevision && selector.expectedRevision !== chosen.revision) {
    throw new BridgeError(
      "INVALID_CONTRACT_CONFLICT",
      `Antigravity conversation "${chosen.title}" (${chosen.conversationId}) revision changed (expected "${selector.expectedRevision}", found "${chosen.revision}").`,
    );
  }

  const appDir = resolveAntigravityAppDir(target);
  return {
    summary: chosen,
    transcriptPath: locateAntigravityTranscriptPath(appDir, chosen.conversationId),
  };
}

export function captureAntigravityBaseline(
  target: AntigravityDesktopTargetConfig,
  conversationId: string,
): AntigravityTranscriptBaseline {
  const { summary, transcriptPath } = readAntigravityDesktopSession(target, {
    sessionId: conversationId,
  });
  if (!summary.canSend || !transcriptPath) {
    throw new BridgeError(
      "TARGET_UNAVAILABLE",
      `Cannot dispatch to Antigravity conversation "${summary.title}" (${summary.conversationId}): ${summary.sendBlockedReason ?? "not ready"}.`,
    );
  }

  const fd = openSync(transcriptPath, "r");
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new BridgeError("TARGET_UNAVAILABLE", "Antigravity transcript is not a regular file.");
    }
    if (st.size > 0) {
      const last = Buffer.alloc(1);
      const readBytes = readSync(fd, last, 0, 1, st.size - 1);
      if (readBytes !== 1 || last[0] !== 0x0a) {
        throw new BridgeError(
          "BUSY_ACTIVE_TURN",
          "Antigravity transcript ends mid-line; wait for the active write to finish before sending.",
        );
      }
    }
    return {
      transcriptPath,
      byteOffset: st.size,
      nextStepIndex: summary.stepCount,
    };
  } finally {
    closeSync(fd);
  }
}

export function enqueueAntigravitySidecarDispatch(params: {
  sidecarDataDir: string;
  dispatchId: string;
  conversationId: string;
  prompt: string;
  promptSha256: string;
  issuedAtMs: number;
  expiresAtMs: number;
}): string {
  const reqPath = join(params.sidecarDataDir, "requests", `${params.dispatchId}.json`);
  writeAtomicJsonFile(reqPath, {
    schemaVersion: 1,
    dispatchId: params.dispatchId,
    conversationId: params.conversationId,
    prompt: params.prompt,
    promptSha256: params.promptSha256,
    issuedAtMs: params.issuedAtMs,
    expiresAtMs: params.expiresAtMs,
  });
  return reqPath;
}

export function readAntigravitySidecarResult(
  sidecarDataDir: string,
  dispatchId: string,
): AntigravitySidecarResultFile | undefined {
  const resPath = join(sidecarDataDir, "results", `${dispatchId}.json`);
  if (!existsSync(resPath)) return undefined;
  try {
    const st = lstatSync(resPath);
    if (!st.isFile() || st.isSymbolicLink() || st.size > 65_536) return undefined;
    const parsed = JSON.parse(readFileSync(resPath, "utf8")) as AntigravitySidecarResultFile;
    if (parsed && parsed.schemaVersion === 1 && parsed.dispatchId === dispatchId) {
      return parsed;
    }
  } catch {
    // Transient write or parse error; retry on next poll.
  }
  return undefined;
}

export function inspectAntigravityMailbox(params: {
  appDir: string;
  conversationId: string;
  sidecarId: string;
  promptSha256: string;
  attemptedAtMs: number;
  returnedAtMs?: number;
  pinnedMessageId?: string;
}): AntigravityMailboxSnapshot {
  const messagesDir = join(
    params.appDir,
    "brain",
    params.conversationId,
    ".system_generated",
    "messages",
  );
  if (!existsSync(messagesDir)) {
    return { state: "not_observed" };
  }

  let candidateIds: string[] = [];
  if (params.pinnedMessageId && UUID_RE.test(params.pinnedMessageId)) {
    candidateIds = [params.pinnedMessageId];
  } else {
    try {
      candidateIds = readdirSync(messagesDir)
        .filter((name) => name.endsWith(".json") && name !== "read.json")
        .map((name) => name.slice(0, -5))
        .filter((id) => UUID_RE.test(id));
    } catch {
      return { state: "not_observed" };
    }
  }

  const windowStart = params.attemptedAtMs - 2_000;
  const windowEnd = (params.returnedAtMs ?? Date.now()) + 10_000;

  let matchedId: string | undefined;
  let matchedTimestamp: string | undefined;
  let matchedAtMs: number | undefined;

  for (const id of candidateIds) {
    const filePath = join(messagesDir, `${id}.json`);
    try {
      const st = lstatSync(filePath);
      if (!st.isFile() || st.isSymbolicLink() || st.size > 512 * 1024) continue;
      if (!params.pinnedMessageId && st.mtimeMs < windowStart) continue;
      const row = JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>;
      if (
        typeof row.id !== "string" ||
        row.id.toLowerCase() !== id.toLowerCase() ||
        typeof row.recipient !== "string" ||
        row.recipient.toLowerCase() !== params.conversationId.toLowerCase() ||
        row.sender !== "system" ||
        row.priority !== "MESSAGE_PRIORITY_HIGH" ||
        typeof row.content !== "string" ||
        typeof row.timestamp !== "string"
      ) {
        continue;
      }
      const tsMs = Date.parse(row.timestamp);
      if (!params.pinnedMessageId && Number.isFinite(tsMs) && (tsMs < windowStart || tsMs > windowEnd)) {
        continue;
      }
      if (sha256Utf8(row.content) !== params.promptSha256) continue;

      const meta = row.sourceMetadata as { sidecar?: { sidecarId?: unknown } } | undefined;
      if (
        meta?.sidecar?.sidecarId &&
        typeof meta.sidecar.sidecarId === "string" &&
        meta.sidecar.sidecarId !== params.sidecarId
      ) {
        continue;
      }
      matchedId = row.id;
      matchedTimestamp = row.timestamp;
      matchedAtMs = Number.isFinite(tsMs) ? tsMs : undefined;
      break;
    } catch {
      continue;
    }
  }

  if (!matchedId) {
    return { state: "not_observed" };
  }

  let isRead = false;
  const readJsonPath = join(messagesDir, "read.json");
  if (existsSync(readJsonPath)) {
    try {
      const readObj = JSON.parse(readFileSync(readJsonPath, "utf8")) as Record<string, unknown>;
      isRead = readObj[matchedId] === true;
    } catch {
      isRead = false;
    }
  }

  const undeliveredMarker = join(messagesDir, "undelivered", matchedId);
  const hasUndelivered = existsSync(undeliveredMarker);

  return {
    state: isRead && !hasUndelivered ? "read" : "pending_undelivered",
    messageId: matchedId,
    ...(matchedTimestamp ? { messageTimestamp: matchedTimestamp } : {}),
    ...(matchedAtMs !== undefined ? { messageAtMs: matchedAtMs } : {}),
  };
}

export function inspectAntigravityExecutorError(params: {
  appDir: string;
  conversationId: string;
  minStepIndex: number;
}): { stepIndex: number; modelKey?: string; summary: string } | undefined {
  const dbPath = join(params.appDir, "conversations", `${params.conversationId}.db`);
  if (!existsSync(dbPath)) return undefined;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec("PRAGMA query_only = ON;");
    const rows = db
      .prepare(
        `SELECT idx, step_payload
         FROM steps
         WHERE idx >= ? AND status = 3 AND typeof(step_payload) = 'blob' AND length(step_payload) <= 262144
         ORDER BY idx DESC
         LIMIT 3`,
      )
      .all(params.minStepIndex) as Array<{ idx?: unknown; step_payload?: unknown }>;
    for (const row of rows) {
      if (typeof row.idx !== "number" || !(row.step_payload instanceof Uint8Array)) continue;
      const latin = Buffer.from(row.step_payload).toString("utf8");
      const modelMatch = /failed to construct executor:\s*unknown model key\s*(MODEL_[A-Z0-9_]{1,80}):\s*model not found/i.exec(
        latin,
      );
      if (modelMatch) {
        return {
          stepIndex: row.idx,
          modelKey: modelMatch[1],
          summary: `Antigravity failed to construct executor for ${modelMatch[1]} (model not found).`,
        };
      }
      const genericMatch = /(failed to construct executor:[ -~]{1,140})/i.exec(latin);
      if (genericMatch) {
        return {
          stepIndex: row.idx,
          summary: `Antigravity executor startup error at step ${row.idx}: ${genericMatch[1]!.trim()}`,
        };
      }
    }
  } catch {
    return undefined;
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close errors.
    }
  }
  return undefined;
}

export function extractHighPrioritySystemMessageContent(row: Record<string, unknown>): string | undefined {
  if (row.source !== "SYSTEM" || row.type !== "SYSTEM_MESSAGE" || typeof row.content !== "string") {
    return undefined;
  }
  const text = row.content.trimEnd();
  const closingTag = "\n</SYSTEM_MESSAGE>";
  if (!text.endsWith(closingTag)) return undefined;
  const headerRe = /<SYSTEM_MESSAGE>\r?\n\[Message\] timestamp=\S+ sender=system priority=MESSAGE_PRIORITY_HIGH content=/;
  const match = headerRe.exec(text);
  if (!match) return undefined;
  const contentStart = match.index + match[0].length;
  const contentEnd = text.length - closingTag.length;
  if (contentEnd < contentStart) return undefined;
  return text.slice(contentStart, contentEnd);
}

export function observeAntigravityTranscriptTurn(params: {
  baseline: AntigravityTranscriptBaseline;
  promptSha256: string;
  conversationIdle: boolean;
  summaryStepCount: number;
}): AntigravityTranscriptObservation {
  const { baseline, promptSha256, conversationIdle, summaryStepCount } = params;
  if (!existsSync(baseline.transcriptPath)) {
    return { status: "awaiting_turn_start" };
  }

  const fd = openSync(baseline.transcriptPath, "r");
  let chunk: Buffer;
  try {
    const st = fstatSync(fd);
    if (st.size <= baseline.byteOffset) {
      return { status: "awaiting_turn_start" };
    }
    const available = Math.min(st.size - baseline.byteOffset, MAX_TRANSCRIPT_APPEND_BYTES);
    chunk = Buffer.alloc(available);
    let readTotal = 0;
    while (readTotal < available) {
      const n = readSync(fd, chunk, readTotal, available - readTotal, baseline.byteOffset + readTotal);
      if (n <= 0) break;
      readTotal += n;
    }
    chunk = chunk.subarray(0, readTotal);
  } finally {
    closeSync(fd);
  }

  const lastNewline = chunk.lastIndexOf(0x0a);
  if (lastNewline <= 0) {
    return { status: "awaiting_turn_start" };
  }

  const lines = chunk
    .subarray(0, lastNewline)
    .toString("utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0);

  const rows: Array<Record<string, unknown>> = [];
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        rows.push(parsed as Record<string, unknown>);
      }
    } catch {
      continue;
    }
  }

  let startIdx = -1;
  let startStepIndex = -1;
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]!;
    const stepIndex = typeof row.step_index === "number" ? row.step_index : -1;
    if (stepIndex < baseline.nextStepIndex) continue;
    const msgContent = extractHighPrioritySystemMessageContent(row);
    if (msgContent !== undefined && sha256Utf8(msgContent) === promptSha256) {
      startIdx = i;
      startStepIndex = stepIndex;
      break;
    }
  }

  if (startIdx === -1) {
    return { status: "awaiting_turn_start" };
  }

  const turnRows: Array<Record<string, unknown>> = [];
  for (let i = startIdx + 1; i < rows.length; i += 1) {
    const row = rows[i]!;
    if (row.type === "USER_INPUT") break;
    if (extractHighPrioritySystemMessageContent(row) !== undefined) break;
    turnRows.push(row);
  }

  let toolsUsedCount = 0;
  let latestModel: string | undefined;
  let currentStepIndex = startStepIndex;
  let lastPlannerWithContent: { stepIndex: number; content: string } | undefined;
  let lastPlannerStepIndex = -1;
  let lastPlannerHadToolCalls = false;

  for (const row of turnRows) {
    if (typeof row.step_index === "number" && row.step_index > currentStepIndex) {
      currentStepIndex = row.step_index;
    }
    if (row.source === "MODEL" && row.type === "PLANNER_RESPONSE" && row.status === "DONE") {
      const stepIdx = typeof row.step_index === "number" ? row.step_index : currentStepIndex;
      lastPlannerStepIndex = stepIdx;
      if (typeof row.model === "string" && row.model.trim()) {
        latestModel = row.model.trim();
      }
      const toolCalls = Array.isArray(row.tool_calls) ? row.tool_calls : [];
      toolsUsedCount += toolCalls.length;
      lastPlannerHadToolCalls = toolCalls.length > 0;
      if (typeof row.content === "string" && row.content.trim().length > 0) {
        lastPlannerWithContent = { stepIndex: stepIdx, content: row.content };
      }
    }
  }

  const summaryCaughtUp = summaryStepCount >= currentStepIndex + 1;
  if (
    conversationIdle &&
    summaryCaughtUp &&
    lastPlannerWithContent &&
    !lastPlannerHadToolCalls &&
    lastPlannerStepIndex >= lastPlannerWithContent.stepIndex
  ) {
    return {
      status: "completed",
      replyText: lastPlannerWithContent.content,
      startStepIndex,
      endStepIndex: currentStepIndex,
      toolsUsedCount,
      ...(latestModel ? { model: latestModel } : {}),
    };
  }

  return {
    status: "in_progress",
    startStepIndex,
    currentStepIndex,
    toolsUsedCount,
    ...(latestModel ? { model: latestModel } : {}),
  };
}

export function parseAntigravityTurnDispatchRecord(
  rawJson?: string,
): AntigravityTurnDispatchRecord | undefined {
  if (!rawJson) return undefined;
  try {
    const parsed = JSON.parse(rawJson) as Partial<AntigravityTurnDispatchRecord>;
    if (
      parsed &&
      parsed.kind === "antigravity_desktop_turn" &&
      typeof parsed.dispatchId === "string" &&
      typeof parsed.conversationId === "string" &&
      typeof parsed.sidecarId === "string" &&
      typeof parsed.promptSha256 === "string" &&
      parsed.baseline &&
      typeof parsed.baseline.transcriptPath === "string" &&
      typeof parsed.baseline.byteOffset === "number" &&
      typeof parsed.baseline.nextStepIndex === "number"
    ) {
      return parsed as AntigravityTurnDispatchRecord;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export function buildAntigravityObservedMeta(params: {
  record: AntigravityTurnDispatchRecord;
  mailbox: AntigravityMailboxSnapshot;
  transcriptObs?: AntigravityTranscriptObservation;
  executorError?: { stepIndex: number; modelKey?: string; summary: string };
}): AntigravityDesktopObservedResult {
  const { record, mailbox, transcriptObs, executorError } = params;
  return {
    conversationId: record.conversationId,
    projectId: record.projectId,
    title: record.title,
    sidecarId: record.sidecarId,
    dispatchId: record.dispatchId,
    mailboxState: mailbox.state,
    ...(mailbox.messageId ?? record.pinnedMessageId
      ? { messageId: mailbox.messageId ?? record.pinnedMessageId }
      : {}),
    ...(mailbox.messageTimestamp ?? record.pinnedMessageTimestamp
      ? { messageTimestamp: mailbox.messageTimestamp ?? record.pinnedMessageTimestamp }
      : {}),
    ...(transcriptObs && transcriptObs.status === "completed"
      ? {
          nativeTurnRange: {
            startStepIndex: transcriptObs.startStepIndex,
            endStepIndex: transcriptObs.endStepIndex,
          },
          toolsUsedCount: transcriptObs.toolsUsedCount,
          ...(transcriptObs.model ? { model: transcriptObs.model } : {}),
        }
      : transcriptObs && transcriptObs.status === "in_progress"
        ? {
            nativeTurnRange: {
              startStepIndex: transcriptObs.startStepIndex,
              endStepIndex: transcriptObs.currentStepIndex,
            },
            toolsUsedCount: transcriptObs.toolsUsedCount,
            ...(transcriptObs.model ? { model: transcriptObs.model } : {}),
          }
        : {}),
    ...(executorError ? { executorError } : {}),
  };
}
