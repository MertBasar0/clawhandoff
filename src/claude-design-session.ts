import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
  discoverMetadataFiles,
  locateTranscriptFile,
  normalizeDesignPath,
  sameCanonicalPath,
  stableReadFile,
} from "./claude-design-paths.js";
import { analyzeClaudeDesignTurn } from "./claude-design-transcript.js";
import {
  checkClaudeSendInput,
  ClaudeSenderCheckError,
  ClaudeSenderOutput,
  senderStopSchema,
  writeFirstSenderStop,
  type ClaudeSenderStop,
  type ClaudeSenderStopReason,
} from "./claude-sender-stop.js";
import type {
  ClaudeDeliveryDiagnosis,
  ClaudeDesignMilestones,
  ClaudeDesignObservedResult,
  ClaudeDesignStage,
  ClaudeDesktopTargetConfig,
  ClaudeSessionSummary,
  ExistingSessionSelector,
  NormalizedDesignFile,
} from "./claude-design-types.js";
import { BridgeError } from "./types.js";

const here = fileURLToPath(import.meta.url);
const sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const uuid = z.string().uuid();
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const safeId = z.string().regex(/^[A-Za-z0-9._:-]{1,200}$/);
const localSessionIdRe = /^local_[0-9a-f-]{36}$/i;
const integer = z.number().int().positive().safe();
const shape = (v: unknown) => z.record(z.unknown()).parse(v);

const nativePeerSchema = z
  .object({
    name: z.string(),
    sessionId: uuid,
    pid: integer,
    startedAt: integer,
    kind: z.literal("interactive"),
    status: z.enum(["idle", "busy", "waiting"]),
    cwd: z.string().optional(),
  })
  .passthrough();

export type ClaudeLivePeer = z.infer<typeof nativePeerSchema>;

const desktopMetadataSchema = z
  .object({
    sessionId: z.string().regex(localSessionIdRe),
    cliSessionId: uuid,
    title: z.string(),
    cwd: z.string().min(1),
    isArchived: z.boolean().optional(),
    permissionMode: z.string().optional(),
    completedTurns: z.number().int().nonnegative().default(0),
    lastAssistantUuid: z.string().nullable().optional(),
    lastAssistantCliSessionId: z.string().nullable().optional(),
    lineageDetached: z.boolean().optional(),
    spawnedFrom: z.unknown().optional(),
    sessionSettings: z.record(z.unknown()).optional(),
  })
  .passthrough();

type ParsedMetadata = z.infer<typeof desktopMetadataSchema>;

/** Reused from 2026-12-08 claude-existing-session.ts: verify unique live interactive peer. */
export function claudeExistingPeer(
  rows: unknown,
  target: { title: string; cliSessionId: string },
): ClaudeLivePeer {
  assert(Array.isArray(rows), "Expected active Claude agents JSON array");
  const matches = rows
    .map(shape)
    .filter(
      (r) =>
        r.sessionId === target.cliSessionId ||
        String(r.name ?? "").toLowerCase() === target.title.toLowerCase(),
    );
  assert.equal(matches.length, 1, "Expected one unique active Claude session matching title and ID");
  const peer = nativePeerSchema.parse(matches[0]);
  assert(
    peer.name === target.title &&
      peer.sessionId === target.cliSessionId &&
      rows.filter((r) => shape(r).pid === peer.pid).length === 1,
    "Claude session identity changed or collided",
  );
  return peer;
}

/** Reused from 2026-12-08 claude-existing-session.ts: verify unique Desktop address in ListAgents. */
export function claudeListedAddress(result: unknown, title: string): string {
  const l = z
    .object({
      listing: z.string(),
      sections: z.array(
        z.object({
          kind: z.string(),
          total: z.number().int(),
          rows: z.array(z.record(z.unknown())),
        }),
      ),
    })
    .parse(result);
  assert(
    l.sections.every((s) => s.total === s.rows.length),
    "Truncated Claude discovery",
  );
  const rows = l.sections.flatMap((section) =>
    section.rows.map((row) => ({ row, kind: section.kind })),
  );
  const matches = rows.filter(
    (i) => String(i.row.name ?? "").toLowerCase() === title.toLowerCase(),
  );
  assert(matches.length === 1 && matches[0]!.kind === "sessions", "Ambiguous or missing Claude session in ListAgents");
  const row = matches[0]!.row;
  assert(
    row.name === title &&
      row.type === "interactive" &&
      row.status === "idle" &&
      typeof row.ref === "string" &&
      /^[a-f0-9]{6}$/.test(row.ref),
    "Claude session is not idle interactive or lacks a valid discriminator",
  );
  assert(
    rows.filter((i) => i.row.ref === row.ref).length === 1,
    "Duplicate Claude discriminator ref",
  );
  const address = `${title} [${row.ref}]`;
  const lines = l.listing
    .split(/\r?\n/u)
    .map((line) =>
      line
        .trim()
        .replace(/^[-*•] +/u, "")
        .split("·")
        .map((s) => s.trim()),
    )
    .filter(
      (line) =>
        line[0]?.toLowerCase().startsWith(title.toLowerCase() + " [") ||
        line[0]?.endsWith(" [" + row.ref + "]"),
    );
  assert(
    lines.length === 1 &&
      lines[0]![0] === address &&
      lines[0]![1] === "interactive" &&
      lines[0]![2] === "idle" &&
      lines[0]![3] === "Claude Desktop session",
    "Claude list is not an unambiguous Desktop address",
  );
  return address;
}

/** Sender always runs in non-interactive prompting ("default") mode; never broadens permissions. */
export function claudeSenderPermissions(): string[] {
  return ["--permission-mode", "default", "--permission-prompts", "none"];
}

function isNativeClaudeExe(target: Pick<ClaudeDesktopTargetConfig, "executable" | "executableArgs">): boolean {
  return (
    process.platform === "win32" &&
    basename(target.executable).toLowerCase() === "claude.exe" &&
    (!target.executableArgs || target.executableArgs.length === 0)
  );
}

const knownBinaries = new Map<string, { key: string; hash: string }>();
function binaryHash(p: string): string {
  const real = realpathSync.native(p);
  const fd = openSync(real, "r");
  try {
    const st = fstatSync(fd, { bigint: true });
    const name = lstatSync(real, { bigint: true });
    assert(
      st.isFile() &&
        st.ino === name.ino &&
        st.dev === name.dev &&
        st.size > 0n &&
        st.size < 700n * 1024n * 1024n,
      "Invalid executable binary",
    );
    const key = [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(":");
    const known = knownBinaries.get(real);
    if (known?.key === key) return known.hash;
    const hash = createHash("sha256");
    const bytes = Buffer.alloc(1024 * 1024);
    for (let n = readSync(fd, bytes); n > 0; n = readSync(fd, bytes)) {
      hash.update(bytes.subarray(0, n));
    }
    const after = fstatSync(fd, { bigint: true });
    assert(st.ctimeNs === after.ctimeNs && st.mtimeNs === after.mtimeNs, "Executable changed during read");
    const value = hash.digest("hex");
    knownBinaries.set(real, { key, hash: value });
    return value;
  } finally {
    closeSync(fd);
  }
}

function runProviderSync(
  target: Pick<ClaudeDesktopTargetConfig, "executable" | "executableArgs" | "rpcTimeoutMs">,
  args: string[],
): string {
  return execFileSync(target.executable, [...(target.executableArgs ?? []), ...args], {
    shell: false,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: target.rpcTimeoutMs ?? 15_000,
    maxBuffer: 8 * 1024 * 1024,
    encoding: "utf8",
  });
}

function powershell(script: string): string {
  assert.equal(process.platform, "win32");
  return execFileSync(
    join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-Command", "$ErrorActionPreference='Stop'; " + script],
    {
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 15_000,
      maxBuffer: 2 * 1024 * 1024,
      encoding: "utf8",
    },
  ).trim();
}

function windowsProcessBirth(pid: number): string | null {
  if (process.platform !== "win32") return null;
  integer.parse(pid);
  try {
    const value = powershell(
      `$p=Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}'; if($null -eq $p){'absent'}else{$p.CreationDate.ToUniversalTime().Ticks.ToString()}`,
    );
    if (value === "absent") return null;
    return z.string().regex(/^\d+$/).parse(value);
  } catch {
    return null;
  }
}

function readJsonFile(p: string, limit = 2 * 1024 * 1024): unknown {
  return JSON.parse(stableReadFile(p, limit).bytes.toString("utf8")) as unknown;
}

function writeOnce(p: string, value: unknown): void {
  const fd = openSync(p, "wx", 0o600);
  try {
    writeFileSync(fd, JSON.stringify(value));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function recordSendReceipt(
  path: string,
  value: { useId: string; providerMessageId: string; senderId: string },
): void {
  try {
    writeOnce(path, value);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    assert.deepEqual(readJsonFile(path), value, "Conflicting Claude send receipt");
  }
}

function readInboundPolicy(
  meta: ParsedMetadata,
): "accept" | "hold" | "refuse" | "unset" {
  const parsePolicy = (v: unknown): "accept" | "hold" | "refuse" | undefined =>
    v === "accept" || v === "hold" || v === "refuse" ? v : undefined;

  const fromSession = parsePolicy(meta.sessionSettings?.crossSessionInbound);
  if (fromSession) return fromSession;

  // Read-only check of project-local settings files (never writes or modifies settings!).
  for (const rel of [
    join(".claude", "settings.local.json"),
    join(".claude", "settings.json"),
  ]) {
    const candidate = join(meta.cwd, rel);
    if (!existsSync(candidate)) continue;
    try {
      const parsed = shape(readJsonFile(candidate, 1024 * 1024));
      const found = parsePolicy(parsed.crossSessionInbound);
      if (found) return found;
    } catch {
      // Ignore unreadable/non-JSON local settings; never fail discovery on optional read.
    }
  }
  return "unset";
}

interface ResolvedSessionData {
  summary: ClaudeSessionSummary;
  metadataFile: string;
  transcriptFile?: string;
  metadataRaw: string;
  livePeer?: ClaudeLivePeer;
  allLiveRows: Record<string, unknown>[];
}

function isAllowlisted(target: ClaudeDesktopTargetConfig, desktopId: string, cliId: string): boolean {
  const set = new Set(target.allowedSessionIds.map((s) => s.toLowerCase()));
  return set.has(desktopId.toLowerCase()) || set.has(cliId.toLowerCase());
}

function resolveAncestry(
  id: string,
  allMetadataFiles: Map<string, string>,
  cache: Map<string, { meta: ParsedMetadata; raw: string; file: string; parentId: string | null; rootId: string }>,
  visited = new Set<string>(),
): { meta: ParsedMetadata; raw: string; file: string; parentId: string | null; rootId: string } {
  const cached = cache.get(id);
  if (cached) return cached;
  if (visited.has(id) || visited.size >= 32) {
    throw new BridgeError("TARGET_UNAVAILABLE", `Cyclic Claude desktop session ancestry detected at "${id}".`);
  }
  visited.add(id);
  const file = allMetadataFiles.get(id);
  if (!file) {
    throw new BridgeError("TARGET_UNAVAILABLE", `Missing Claude Desktop metadata file for session "${id}".`);
  }
  const raw = stableReadFile(file, 32 * 1024 * 1024).bytes.toString("utf8");
  const meta = desktopMetadataSchema.parse(JSON.parse(raw));
  if (meta.sessionId !== id) {
    throw new BridgeError("TARGET_UNAVAILABLE", `Claude metadata sessionId mismatch in "${file}".`);
  }
  let parentId: string | null = null;
  if (meta.lineageDetached !== true && meta.spawnedFrom && typeof meta.spawnedFrom === "object") {
    const sp = meta.spawnedFrom as Record<string, unknown>;
    if (typeof sp.sessionId === "string" && localSessionIdRe.test(sp.sessionId)) {
      parentId = sp.sessionId;
    }
  }
  let rootId = id;
  if (parentId && allMetadataFiles.has(parentId)) {
    const parent = resolveAncestry(parentId, allMetadataFiles, cache, visited);
    rootId = parent.rootId;
  } else if (parentId) {
    rootId = parentId;
  }
  const entry = { meta, raw, file, parentId, rootId };
  cache.set(id, entry);
  return entry;
}

function queryLiveAgents(target: ClaudeDesktopTargetConfig): {
  ok: boolean;
  rows: Record<string, unknown>[];
  error?: string;
} {
  try {
    const raw = runProviderSync(target, ["agents", "--json"]);
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) {
      return { ok: false, rows: [], error: "Claude agents --json did not return an array." };
    }
    return {
      ok: true,
      rows: parsed.filter((r): r is Record<string, unknown> => typeof r === "object" && r !== null && !Array.isArray(r)),
    };
  } catch (err) {
    return {
      ok: false,
      rows: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function loadAllowlistedSessions(target: ClaudeDesktopTargetConfig): ResolvedSessionData[] {
  const metadataFiles = discoverMetadataFiles(target.sessionDirectory);
  const cache = new Map<
    string,
    { meta: ParsedMetadata; raw: string; file: string; parentId: string | null; rootId: string }
  >();
  const liveQuery = queryLiveAgents(target);
  const liveRows = liveQuery.rows;

  // Build title counts across ALL live interactive sessions (including unallowlisted ones) so
  // name-based `ListAgents`/`SendMessage` can never hit an unallowlisted same-titled chat!
  const liveTitleCounts = new Map<string, number>();
  for (const row of liveRows) {
    if (row.kind !== "interactive" || typeof row.name !== "string") continue;
    const key = row.name.toLowerCase();
    liveTitleCounts.set(key, (liveTitleCounts.get(key) ?? 0) + 1);
  }

  const parsedAllowlisted: Array<{
    meta: ParsedMetadata;
    raw: string;
    file: string;
    parentId: string | null;
    rootId: string;
  }> = [];

  for (const sessionId of metadataFiles.keys()) {
    const item = resolveAncestry(sessionId, metadataFiles, cache);
    if (isAllowlisted(target, item.meta.sessionId, item.meta.cliSessionId)) {
      parsedAllowlisted.push(item);
    }
  }

  // Also count duplicate titles among non-archived allowlisted sessions.
  const allowlistedTitleCounts = new Map<string, number>();
  for (const item of parsedAllowlisted) {
    if (item.meta.isArchived === true) continue;
    const key = item.meta.title.toLowerCase();
    allowlistedTitleCounts.set(key, (allowlistedTitleCounts.get(key) ?? 0) + 1);
  }

  const results: ResolvedSessionData[] = [];
  for (const item of parsedAllowlisted) {
    const { meta, raw, file, parentId, rootId } = item;
    const archived = meta.isArchived === true;
    const transcriptFile = locateTranscriptFile(target.transcriptDirectories, meta.cliSessionId);
    const transcriptDigest = transcriptFile
      ? sha(stableReadFile(transcriptFile, 128 * 1024 * 1024).bytes)
      : "missing-transcript";

    const matchingLive = liveRows.filter(
      (r) => r.sessionId === meta.cliSessionId && r.kind === "interactive",
    );
    let livePeer: ClaudeLivePeer | undefined;
    if (matchingLive.length === 1) {
      const parsed = nativePeerSchema.safeParse(matchingLive[0]);
      if (parsed.success) livePeer = parsed.data;
    }

    const titleKey = meta.title.toLowerCase();
    const liveTitleCount = liveTitleCounts.get(titleKey) ?? 0;
    const allowTitleCount = allowlistedTitleCounts.get(titleKey) ?? 0;
    const titleCollisionCount = Math.max(liveTitleCount, allowTitleCount);
    const titleUnique = titleCollisionCount <= 1;

    const live = Boolean(livePeer);
    const liveStatus: ClaudeSessionSummary["liveStatus"] = livePeer ? livePeer.status : "offline";
    const cwdMatchesLive = livePeer
      ? livePeer.cwd === undefined || sameCanonicalPath(meta.cwd, livePeer.cwd)
      : false;
    const liveTitleMatches = livePeer ? livePeer.name === meta.title : false;
    const pidUnique = livePeer
      ? liveRows.filter((r) => r.pid === livePeer!.pid).length === 1
      : false;

    const permissionMode = meta.permissionMode ?? "default";
    const inboundPolicy = readInboundPolicy(meta);

    let sendBlockedReason: string | undefined;
    if (archived) {
      sendBlockedReason = "Session is archived.";
    } else if (!liveQuery.ok) {
      sendBlockedReason = `Live Claude session discovery unavailable: ${liveQuery.error ?? "unknown error"}`;
    } else if (!live) {
      sendBlockedReason = "Session is not currently active in Claude agents --json.";
    } else if (!titleUnique) {
      sendBlockedReason = `Duplicate title "${meta.title}" detected across ${titleCollisionCount} sessions; disambiguate or rename before sending.`;
    } else if (!liveTitleMatches) {
      sendBlockedReason = `Live title "${livePeer!.name}" differs from Desktop metadata title "${meta.title}".`;
    } else if (!cwdMatchesLive) {
      sendBlockedReason = `Live working directory "${livePeer!.cwd ?? ""}" differs from Desktop metadata workspace "${meta.cwd}".`;
    } else if (!pidUnique) {
      sendBlockedReason = `Live PID ${livePeer!.pid} is shared across multiple Claude sessions.`;
    } else if (liveStatus !== "idle") {
      sendBlockedReason = `Session is currently ${liveStatus} (must be idle before dispatch).`;
    } else if (!transcriptFile) {
      sendBlockedReason = `Transcript file ${meta.cliSessionId}.jsonl not found in configured transcriptDirectories.`;
    }

    const revision = sha(
      JSON.stringify([
        meta.sessionId,
        meta.cliSessionId,
        meta.title,
        meta.cwd,
        parentId,
        rootId,
        archived,
        permissionMode,
        inboundPolicy,
        meta.completedTurns,
        meta.lastAssistantUuid ?? null,
        sha(raw),
        transcriptDigest,
        livePeer ? [livePeer.pid, livePeer.startedAt, livePeer.status, livePeer.name, livePeer.cwd ?? null] : null,
      ]),
    );

    results.push({
      summary: {
        provider: "claude",
        sessionId: meta.sessionId,
        cliSessionId: meta.cliSessionId,
        title: meta.title,
        cwd: meta.cwd,
        parentId,
        rootId,
        archived,
        permissionMode,
        inboundPolicy,
        live,
        liveStatus,
        ...(livePeer ? { pid: livePeer.pid, startedAt: livePeer.startedAt } : {}),
        completedTurns: meta.completedTurns,
        lastAssistantUuid: meta.lastAssistantUuid ?? null,
        titleUnique,
        titleCollisionCount,
        cwdMatchesLive,
        revision,
        canSend: sendBlockedReason === undefined,
        ...(sendBlockedReason ? { sendBlockedReason } : {}),
      },
      metadataFile: file,
      transcriptFile,
      metadataRaw: raw,
      livePeer,
      allLiveRows: liveRows,
    });
  }

  return results.sort((a, b) => a.summary.title.localeCompare(b.summary.title) || a.summary.sessionId.localeCompare(b.summary.sessionId));
}

export function listClaudeDesktopSessions(
  target: ClaudeDesktopTargetConfig,
  filter?: { title?: string },
): ClaudeSessionSummary[] {
  const all = loadAllowlistedSessions(target).map((r) => r.summary);
  if (!filter?.title) return all;
  const needle = filter.title.trim().toLowerCase();
  return all.filter((s) => s.title.toLowerCase() === needle);
}

export function readClaudeDesktopSession(
  target: ClaudeDesktopTargetConfig,
  selector: ExistingSessionSelector,
): ResolvedSessionData {
  if (!selector.sessionId && !selector.cliSessionId && !selector.title) {
    throw new BridgeError(
      "INVALID_INPUT",
      "Specify sessionId, cliSessionId, or title to select an allowlisted Claude Desktop Code chat.",
    );
  }
  const all = loadAllowlistedSessions(target);

  let candidates = all;
  if (selector.sessionId) {
    if (!isAllowlisted(target, selector.sessionId, selector.sessionId)) {
      throw new BridgeError(
        "INVALID_INPUT",
        `Claude session "${selector.sessionId}" is outside this target's allowedSessionIds.`,
      );
    }
    candidates = candidates.filter(
      (c) => c.summary.sessionId.toLowerCase() === selector.sessionId!.toLowerCase(),
    );
  }
  if (selector.cliSessionId) {
    candidates = candidates.filter(
      (c) => c.summary.cliSessionId.toLowerCase() === selector.cliSessionId!.toLowerCase(),
    );
  }
  if (selector.title) {
    const titleKey = selector.title.trim().toLowerCase();
    candidates = candidates.filter((c) => c.summary.title.toLowerCase() === titleKey);
  }

  if (candidates.length === 0) {
    const desc = [
      selector.title ? `title="${selector.title}"` : undefined,
      selector.sessionId ? `sessionId="${selector.sessionId}"` : undefined,
      selector.cliSessionId ? `cliSessionId="${selector.cliSessionId}"` : undefined,
    ]
      .filter(Boolean)
      .join(", ");
    throw new BridgeError(
      "TARGET_UNAVAILABLE",
      `No allowlisted Claude Desktop Code chat matched (${desc}).`,
      "Call bridge_sessions_list to inspect allowlisted open chats and confirm the exact title, sessionId, cliSessionId, and workspace.",
    );
  }

  if (candidates.length > 1) {
    const list = candidates
      .map(
        (c) =>
          `${c.summary.title} (sessionId=${c.summary.sessionId}, cliSessionId=${c.summary.cliSessionId}, cwd=${c.summary.cwd}, status=${c.summary.liveStatus})`,
      )
      .join("; ");
    throw new BridgeError(
      "INVALID_CONTRACT_CONFLICT",
      `Ambiguous Claude chat selection: ${candidates.length} allowlisted chats share the same title "${selector.title ?? candidates[0]!.summary.title}": ${list}. Zero messages were sent.`,
      "Disambiguate the duplicate chat titles in Claude Desktop and explicitly pin both sessionId and cliSessionId before sending.",
    );
  }

  const chosen = candidates[0]!;
  if (selector.title && chosen.summary.title !== selector.title.trim()) {
    throw new BridgeError(
      "INVALID_CONTRACT_CONFLICT",
      `Selected chat title "${chosen.summary.title}" differs in exact spelling/case from requested "${selector.title}". Zero messages were sent.`,
    );
  }
  if (!chosen.summary.titleUnique) {
    throw new BridgeError(
      "INVALID_CONTRACT_CONFLICT",
      `Duplicate live title collision for "${chosen.summary.title}" (${chosen.summary.titleCollisionCount} active/allowlisted sessions share this title). Pinning sessionId=${chosen.summary.sessionId}, cliSessionId=${chosen.summary.cliSessionId} is still ambiguous for Claude peer addressing. Zero messages were sent.`,
      `Rename the duplicate chat(s) in Claude Desktop so "${chosen.summary.title}" is unique among open chats, then confirm sessionId=${chosen.summary.sessionId} and cliSessionId=${chosen.summary.cliSessionId}.`,
    );
  }
  if (selector.expectedCwd && !sameCanonicalPath(chosen.summary.cwd, selector.expectedCwd)) {
    throw new BridgeError(
      "INVALID_CONTRACT_CONFLICT",
      `Target chat "${chosen.summary.title}" workspace "${chosen.summary.cwd}" differs from expected workspace "${selector.expectedCwd}". Zero messages were sent.`,
      `Verify you selected the intended chat (sessionId=${chosen.summary.sessionId}, cwd=${chosen.summary.cwd}) and update expectedCwd if appropriate.`,
    );
  }
  if (
    selector.expectedParentSessionId !== undefined &&
    chosen.summary.parentId !== selector.expectedParentSessionId
  ) {
    throw new BridgeError(
      "INVALID_CONTRACT_CONFLICT",
      `Target chat "${chosen.summary.title}" parentId "${chosen.summary.parentId ?? "null"}" differs from pinned expectedParentSessionId "${selector.expectedParentSessionId ?? "null"}". Zero messages were sent.`,
    );
  }
  if (
    selector.expectedRootSessionId !== undefined &&
    chosen.summary.rootId !== selector.expectedRootSessionId
  ) {
    throw new BridgeError(
      "INVALID_CONTRACT_CONFLICT",
      `Target chat "${chosen.summary.title}" rootId "${chosen.summary.rootId}" differs from pinned expectedRootSessionId "${selector.expectedRootSessionId}". Zero messages were sent.`,
    );
  }
  if (selector.expectedRevision && chosen.summary.revision !== selector.expectedRevision) {
    throw new BridgeError(
      "INVALID_CONTRACT_CONFLICT",
      `Target chat "${chosen.summary.title}" (sessionId=${chosen.summary.sessionId}) changed since it was selected (expected revision ${selector.expectedRevision}, current ${chosen.summary.revision}). Zero messages were sent.`,
      "Call bridge_session_read to inspect the updated chat identity/state before sending.",
    );
  }

  return chosen;
}

export interface ClaudeDesignSendRequest {
  requestId: string;
  handoffId: string;
  turnId: string;
  turnNumber: number;
  desktopSessionId: string;
  cliSessionId: string;
  title: string;
  expectedCwd: string;
  parentSessionId: string | null;
  rootSessionId: string;
  promptText: string;
  workspaceRoot: string;
  files: NormalizedDesignFile[];
  controlDirectory: string;
  metadataFile: string;
  transcriptFile: string;
}

export function buildClaudeDesignEnvelope(requestId: string, promptText: string): string {
  return `[clawhandoff-message:${requestId}]\n${promptText}`;
}

function claimFingerprint(
  target: Pick<ClaudeDesktopTargetConfig, "executable" | "executableArgs" | "executableSha256" | "targetId">,
  req: ClaudeDesignSendRequest,
): string {
  return sha(
    JSON.stringify([
      target.targetId,
      target.executable,
      target.executableArgs ?? [],
      target.executableSha256 ?? null,
      req.requestId,
      req.handoffId,
      req.turnId,
      req.desktopSessionId,
      req.cliSessionId,
      req.title,
      normalizeDesignPath(req.expectedCwd).matchKey,
      req.parentSessionId,
      req.rootSessionId,
      req.promptText,
      req.files.map((f) => [f.matchKey, f.kind]),
    ]),
  );
}

function controlFiles(req: Pick<ClaudeDesignSendRequest, "controlDirectory" | "cliSessionId" | "handoffId" | "turnId">) {
  const prefix = join(
    req.controlDirectory,
    "claude-design-" + sha(JSON.stringify([req.cliSessionId, req.handoffId, req.turnId])),
  );
  return {
    base: prefix + ".json",
    listStart: prefix + ".list-start.json",
    list: prefix + ".list.json",
    intent: prefix + ".intent.json",
    grant: prefix + ".grant.json",
    used: prefix + ".used.json",
    sent: prefix + ".sent.json",
    senderSettings: prefix + ".settings.json",
    stop: prefix + ".sender-stop.json",
  };
}

type ControlFiles = ReturnType<typeof controlFiles>;

interface ReceiverPin {
  pid: number;
  startedAt: number;
  birth: string | null;
  completedTurns: number;
  permissionMode: string;
  inboundPolicy: "accept" | "hold" | "refuse" | "unset";
}

interface DesignClaim {
  version: 1;
  target: {
    targetId: string;
    executable: string;
    executableArgs?: string[];
    executableSha256?: string;
    sessionDirectory: string;
    transcriptDirectories: string[];
    allowedSessionIds: string[];
    rpcTimeoutMs?: number;
  };
  req: ClaudeDesignSendRequest;
  fingerprint: string;
  senderId: string;
  start: number;
  deadline: number;
  coordinator: { pid: number; birth: string | null };
  receiver: ReceiverPin;
  baseline: { size: number; digest: string; identity: string };
}

type NoSendProof =
  | { state: "never-started" }
  | { state: "observed-close"; code: number | null }
  | {
      state: "process-inventory";
      coordinator: "gone" | "same";
      sender: "absent" | "present-or-unknown";
      checkedAt: number;
    };

const noSendProofSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("never-started") }).strict(),
  z.object({ state: z.literal("observed-close"), code: z.number().int().nullable() }).strict(),
  z
    .object({
      state: z.literal("process-inventory"),
      coordinator: z.enum(["gone", "same"]),
      sender: z.enum(["absent", "present-or-unknown"]),
      checkedAt: integer,
    })
    .strict(),
]);

function negativeProofValid(
  c: Pick<DesignClaim, "coordinator" | "deadline">,
  p: NoSendProof,
): boolean {
  return (
    p.state === "observed-close" ||
    p.state === "never-started" ||
    (p.coordinator === "gone" && p.sender === "absent") ||
    (p.sender === "absent" && p.checkedAt >= c.deadline)
  );
}

/** Reused from 2026-12-08 claude-existing-session.ts: exclusive pre-grant refusal fence. */
export function fenceClaudePregrant(
  f: { grant: string; used: string; sent: string },
  c: Pick<DesignClaim, "fingerprint" | "senderId" | "coordinator" | "deadline">,
  proof: NoSendProof,
): boolean {
  if (existsSync(f.grant)) {
    const gate = shape(readJsonFile(f.grant));
    return gate.decision === "refused";
  }
  if (existsSync(f.used) || existsSync(f.sent) || !negativeProofValid(c, proof)) return false;
  try {
    writeOnce(f.grant, {
      decision: "refused",
      fingerprint: c.fingerprint,
      senderId: c.senderId,
      proof,
    });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
  }
  const gate = shape(readJsonFile(f.grant));
  return gate.decision === "refused";
}

function lastSenderStage(f: ControlFiles, initialized: boolean): ClaudeSenderStop["lastStage"] {
  if (existsSync(f.sent)) return "provider_receipt";
  if (existsSync(f.used)) return "grant_consumed";
  if (existsSync(f.grant) && shape(readJsonFile(f.grant)).decision === "grant") return "granted";
  if (existsSync(f.intent)) return "intent_recorded";
  if (existsSync(f.list)) return "target_verified";
  if (existsSync(f.listStart)) return "listing";
  if (initialized) return "initialized";
  return existsSync(f.senderSettings) ? "configured" : "claimed";
}

function recordStop(
  f: ControlFiles,
  reason: ClaudeSenderStopReason,
  initialized = false,
  exit: Pick<ClaudeSenderStop, "exitCode" | "signal"> = {},
): void {
  try {
    if (!existsSync(f.stop)) {
      writeFirstSenderStop(f.stop, {
        version: 1,
        lastStage: lastSenderStage(f, initialized),
        reason,
        ...exit,
      });
    }
  } catch {
    // Telemetry never overrides authoritative delivery evidence.
  }
}

function readStopFile(path: string): ClaudeSenderStop | undefined {
  if (!existsSync(path)) return undefined;
  try {
    return senderStopSchema.parse(readJsonFile(path, 2048));
  } catch {
    return undefined;
  }
}

function verifyLiveTargetForClaim(
  target: ClaudeDesktopTargetConfig,
  req: ClaudeDesignSendRequest,
  expectedPin?: ReceiverPin,
): ReceiverPin {
  if (target.executableSha256) {
    assert.equal(
      binaryHash(target.executable),
      digest.parse(target.executableSha256),
      "Unpinned Claude executable binary digest",
    );
  }
  const versionText = runProviderSync(target, ["--version"]).trim();
  const verMatch = /^(\d+)\.(\d+)\.(\d+) \(Claude Code\)$/.exec(versionText);
  const versionOk =
    verMatch !== null &&
    (Number(verMatch[1]) > 2 ||
      (Number(verMatch[1]) === 2 &&
        (Number(verMatch[2]) > 1 || (Number(verMatch[2]) === 1 && Number(verMatch[3]) >= 295))));
  assert(
    versionOk,
    `Unsupported Claude CLI version "${versionText}" (expected >= 2.1.295)`,
  );

  const resolved = readClaudeDesktopSession(target, {
    sessionId: req.desktopSessionId,
    cliSessionId: req.cliSessionId,
    title: req.title,
    expectedCwd: req.expectedCwd,
    expectedParentSessionId: req.parentSessionId,
    expectedRootSessionId: req.rootSessionId,
  });
  const s = resolved.summary;
  if (!s.canSend || !resolved.livePeer) {
    throw new BridgeError(
      "TARGET_UNAVAILABLE",
      `Target chat "${s.title}" (${s.sessionId}) is not ready to receive: ${s.sendBlockedReason ?? "not idle"}`,
    );
  }
  // Also run strict claudeExistingPeer check against all live rows.
  const peer = claudeExistingPeer(resolved.allLiveRows, {
    title: req.title,
    cliSessionId: req.cliSessionId,
  });
  assert(
    peer.status === "idle",
    `Target Claude chat "${req.title}" is currently ${peer.status}`,
  );
  if (peer.cwd !== undefined) {
    assert(
      sameCanonicalPath(peer.cwd, req.expectedCwd),
      `Live working directory "${peer.cwd}" differs from expected "${req.expectedCwd}"`,
    );
  }

  const birth = isNativeClaudeExe(target) ? windowsProcessBirth(peer.pid) : null;
  if (isNativeClaudeExe(target)) {
    assert(birth !== null, `Live Claude receiver PID ${peer.pid} is not running`);
  }

  const pin: ReceiverPin = {
    pid: peer.pid,
    startedAt: peer.startedAt,
    birth,
    completedTurns: s.completedTurns,
    permissionMode: s.permissionMode,
    inboundPolicy: s.inboundPolicy,
  };
  if (expectedPin) {
    assert(
      pin.pid === expectedPin.pid &&
        pin.startedAt === expectedPin.startedAt &&
        pin.birth === expectedPin.birth &&
        pin.completedTurns === expectedPin.completedTurns,
      "Live Claude receiver identity or turn count changed before dispatch",
    );
  }
  return pin;
}

function checkAges(start: number, deadline: number): void {
  const now = Date.now();
  assert(
    now >= start && now < deadline && deadline - start <= 130_000,
    "Claude send authorization expired",
  );
}

async function readHookEvent(): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    assert(size <= 2 * 1024 * 1024, "Hook event too large");
    chunks.push(bytes);
  }
  return shape(JSON.parse(Buffer.concat(chunks).toString("utf8")));
}

/**
 * Executed by Claude Code as the headless sender's PreToolUse/PostToolUse hook (`--sender-hook`).
 * Re-verifies target address, exact payload, live receiver identity, and one-shot coordinator grant.
 */
async function runSenderHook(): Promise<void> {
  const basePath = process.argv[3];
  assert(basePath, "Missing claim file path");
  const claim = readJsonFile(basePath) as DesignClaim;
  const { target: tRaw, req } = claim;
  const target: ClaudeDesktopTargetConfig = {
    transport: "desktop",
    provider: "claude",
    ...tRaw,
  };
  const files = controlFiles(req);
  assert.equal(resolve(files.base), resolve(basePath));
  assert.equal(claimFingerprint(target, req), claim.fingerprint);

  let reason: ClaudeSenderStopReason = "invalid_hook_event";
  const validateOwner = () => {
    reason = "receiver_changed";
    verifyLiveTargetForClaim(target, req, claim.receiver);
  };
  const checkTime = (listedAt?: number) => {
    reason = "expired_authorization";
    checkAges(claim.start, claim.deadline);
    if (listedAt !== undefined) {
      assert(Date.now() >= listedAt && Date.now() - listedAt <= 45_000);
    }
  };

  try {
    const e = await readHookEvent();
    const useId = safeId.parse(e.tool_use_id);
    reason = "invalid_sender_identity";
    assert(
      e.session_id === claim.senderId &&
        typeof e.cwd === "string" &&
        sameCanonicalPath(e.cwd, req.controlDirectory) &&
        e.agent_id == null &&
        e.parent_tool_use_id == null,
    );
    if (e.hook_event_name === "PreToolUse") {
      assert.equal(e.permission_mode, "default", "Unexpected sender permission mode");
    }

    if (e.hook_event_name === "PostToolUse" && e.tool_name === "SendMessage") {
      reason = "receipt_mismatch";
      const response = shape(e.tool_response);
      if (response.success !== true || !uuid.safeParse(response.msg_id).success) {
        return; // Host stream handles explicit provider rejection / timeout classification.
      }
      assert.deepEqual(readJsonFile(files.used), {
        fingerprint: claim.fingerprint,
        useId,
      });
      recordSendReceipt(files.sent, {
        useId,
        providerMessageId: uuid.parse(response.msg_id),
        senderId: claim.senderId,
      });
      return;
    }

    checkTime();
    if (e.tool_name === "ListAgents") {
      reason = "invalid_discovery";
      assert.deepEqual(e.tool_input, {});
      if (e.hook_event_name === "PreToolUse") {
        writeOnce(files.listStart, { useId });
        return;
      }
      assert(
        e.hook_event_name === "PostToolUse" &&
          shape(readJsonFile(files.listStart)).useId === useId,
      );
      const address = claudeListedAddress(e.tool_response, req.title);
      validateOwner();
      reason = "control_write_failed";
      writeOnce(files.list, { address, at: Date.now() });
      return;
    }

    reason = "invalid_hook_event";
    assert(e.hook_event_name === "PreToolUse" && e.tool_name === "SendMessage");
    reason = "invalid_discovery";
    const { address, at } = z.object({ address: z.string(), at: integer }).parse(readJsonFile(files.list));
    checkClaudeSendInput(
      e.tool_input,
      buildClaudeDesignEnvelope(req.requestId, req.promptText),
      `Clawhandoff ${req.requestId}`,
      address,
    );
    checkTime(at);
    reason = "control_write_failed";
    writeOnce(files.intent, { fingerprint: claim.fingerprint, useId });
    while (!existsSync(files.grant)) {
      checkTime(at);
      await delay(50);
    }
    reason = "invalid_grant";
    assert.deepEqual(readJsonFile(files.grant), {
      decision: "grant",
      fingerprint: claim.fingerprint,
      useId,
    });
    validateOwner();
    checkTime(at);
    reason = "control_write_failed";
    writeOnce(files.used, { fingerprint: claim.fingerprint, useId });
  } catch (error) {
    recordStop(files, error instanceof ClaudeSenderCheckError ? error.reason : reason);
    throw error;
  }
}

export interface ClaudeDesignObservationResult {
  state: "pending" | "completed" | "refused" | "uncertain" | "failed";
  providerMessageId?: string;
  providerTurnId?: string;
  answer?: string;
  reason: string;
  observed: ClaudeDesignObservedResult;
}

const LOCAL_PRE_SEND_STOP_REASONS = new Set<ClaudeSenderStopReason>([
  "invalid_hook_event",
  "invalid_sender_identity",
  "invalid_discovery",
  "receiver_changed",
  "expired_authorization",
  "invalid_send_fields",
  "wrong_recipient",
  "message_mismatch",
  "legacy_content_mismatch",
  "summary_mismatch",
  "invalid_grant",
  "control_write_failed",
  "settings_write_failed",
  "spawn_failed",
  "sender_argument_error",
  "sender_startup_error",
  "invalid_tool_inventory",
  "invalid_send_call",
]);

const PROVIDER_EXPLICIT_REJECT_REASONS = new Set<ClaudeSenderStopReason>([
  "provider_rejected_send",
  "provider_authentication",
  "provider_access_denied",
  "provider_billing",
  "provider_rate_limit",
  "provider_model_unavailable",
  "provider_invalid_request",
  "provider_unavailable",
  "provider_client_version",
  "provider_response_limit",
]);

const PROVIDER_TIMEOUT_REASONS = new Set<ClaudeSenderStopReason>([
  "provider_send_timeout",
  "provider_connection",
]);

function assessPermissionCompatibility(
  targetPermissionMode: string,
  inboundPolicy: "accept" | "hold" | "refuse" | "unset",
  requestVisible: boolean,
  senderAccepted: boolean,
): ClaudeDeliveryDiagnosis["permissionAssessment"] {
  if (inboundPolicy === "refuse") {
    return {
      status: "observed_mismatch",
      detail: `Observed crossSessionInbound="refuse" on target chat (permissionMode="${targetPermissionMode}"); Claude Code drops inbound peer messages under refuse.`,
    };
  }
  if (inboundPolicy === "hold") {
    return {
      status: "observed_mismatch",
      detail: `Observed crossSessionInbound="hold" on target chat (permissionMode="${targetPermissionMode}"); inbound peer messages wait for explicit approval in that chat.`,
    };
  }
  if (inboundPolicy === "unset" && targetPermissionMode === "bypassPermissions") {
    return {
      status: "observed_mismatch",
      detail:
        'Observed permission mismatch: sender runs in prompting ("default") mode while target runs in "bypassPermissions" with no explicit crossSessionInbound override. Claude Code holds cross-mode inbound messages by default until approved in the target chat.',
    };
  }
  if (requestVisible) {
    return {
      status: "compatible",
      detail: `Target chat (permissionMode="${targetPermissionMode}", inboundPolicy="${inboundPolicy}") accepted the prompting peer message.`,
    };
  }
  if (senderAccepted) {
    return {
      status: "possible_unconfirmed",
      detail: `No mismatch observed in target metadata/project settings (permissionMode="${targetPermissionMode}", inboundPolicy="${inboundPolicy}"), though user-level or managed Claude crossSessionInbound settings could still hold the message without confirming a drop.`,
    };
  }
  return {
    status: "unknown",
    detail: `Target permissionMode="${targetPermissionMode}", inboundPolicy="${inboundPolicy}".`,
  };
}

function buildReattachCommand(handoffId: string, configPath?: string): string {
  const cfg = configPath ? `--config ${JSON.stringify(configPath)} ` : "";
  return `clawhandoff handoff-attach ${cfg}--handoff-id ${handoffId}`;
}

export function buildLocalPreSendRefusalObservation(params: {
  handoffId: string;
  requestId: string;
  turnId: string;
  turnNumber: number;
  target: {
    desktopSessionId: string;
    cliSessionId: string;
    title: string;
    cwd: string;
    parentId: string | null;
    rootId: string;
    permissionMode?: string;
    inboundPolicy?: "accept" | "hold" | "refuse" | "unset";
  };
  files: NormalizedDesignFile[];
  reason: string;
  operatorAction?: string;
  configPath?: string;
}): ClaudeDesignObservedResult {
  const permissionMode = params.target.permissionMode ?? "unknown";
  const inboundPolicy = params.target.inboundPolicy ?? "unset";
  const filesEntries = params.files.map((f) => ({
    path: f.canonicalPath,
    requestedPath: f.requestedPath,
    displayName: f.displayName,
    kind: f.kind,
    ...(f.label ? { label: f.label } : {}),
    status: "awaiting_evidence" as const,
    htmlRendered: f.kind === "html" ? false : null,
    failedAttempts: [],
    note: "Not sent because local pre-send verification refused dispatch.",
  }));
  const reattachCommand = buildReattachCommand(params.handoffId, params.configPath);
  return {
    target: {
      desktopSessionId: params.target.desktopSessionId,
      cliSessionId: params.target.cliSessionId,
      title: params.target.title,
      cwd: params.target.cwd,
      parentId: params.target.parentId,
      rootId: params.target.rootId,
      permissionMode,
      inboundPolicy,
    },
    requestId: params.requestId,
    handoffId: params.handoffId,
    turnId: params.turnId,
    turnNumber: params.turnNumber,
    milestones: {
      senderAccepted: { observed: false },
      requestVisibleInReceiver: { observed: false },
      filesOpened: {
        verifiedCount: 0,
        totalCount: filesEntries.length,
        pendingCount: filesEntries.length,
        ratio: `0/${filesEntries.length}`,
        files: filesEntries,
        unmatchedReads: [],
      },
      designStarted: {
        observed: false,
        reason: "Local pre-send check refused dispatch before sending any message.",
      },
      turnClosed: { observed: false },
    },
    lastVerifiedStage: "local_refused",
    missingEvidence: ["local_pre_send_refusal"],
    diagnosis: {
      category: "local_pre_send_refusal",
      summary: params.reason,
      targetChat: {
        title: params.target.title,
        desktopSessionId: params.target.desktopSessionId,
        cliSessionId: params.target.cliSessionId,
        cwd: params.target.cwd,
        permissionMode,
        inboundPolicy,
      },
      senderPermissionMode: "default",
      permissionAssessment: assessPermissionCompatibility(permissionMode, inboundPolicy, false, false),
      observerWaitExpired: false,
      providerDroppedAssumed: false,
      operatorAction:
        params.operatorAction ??
        `Verify the target Claude Desktop chat "${params.target.title}" (sessionId=${params.target.desktopSessionId}, cliSessionId=${params.target.cliSessionId}, cwd=${params.target.cwd}) and start a new request once ready.`,
      reattachCommand,
      reattachMcpTool: {
        tool: "bridge_handoff_attach",
        arguments: { handoffId: params.handoffId },
      },
    },
    sendsRecorded: 0,
  };
}

/**
 * Purely read-only observation of an existing Claude design handoff turn (never launches a sender).
 */
export async function observeClaudeDesignTask(
  target: ClaudeDesktopTargetConfig,
  req: ClaudeDesignSendRequest,
  options: { observerWaitExpired?: boolean; configPath?: string } = {},
): Promise<ClaudeDesignObservationResult> {
  const files = controlFiles(req);
  const reattachCommand = buildReattachCommand(req.handoffId, options.configPath);
  const observerWaitExpired = options.observerWaitExpired === true;

  if (!existsSync(files.base)) {
    const emptyFiles = req.files.map((f) => ({
      path: f.canonicalPath,
      requestedPath: f.requestedPath,
      displayName: f.displayName,
      kind: f.kind,
      ...(f.label ? { label: f.label } : {}),
      status: "awaiting_evidence" as const,
      htmlRendered: f.kind === "html" ? false : null,
      failedAttempts: [],
      note: "Awaiting dispatch claim.",
    }));
    return {
      state: "uncertain",
      reason: "No native Claude dispatch claim file exists for this turn; do not replay automatically.",
      observed: {
        target: {
          desktopSessionId: req.desktopSessionId,
          cliSessionId: req.cliSessionId,
          title: req.title,
          cwd: req.expectedCwd,
          parentId: req.parentSessionId,
          rootId: req.rootSessionId,
          permissionMode: "unknown",
          inboundPolicy: "unset",
        },
        requestId: req.requestId,
        handoffId: req.handoffId,
        turnId: req.turnId,
        turnNumber: req.turnNumber,
        milestones: {
          senderAccepted: { observed: false },
          requestVisibleInReceiver: { observed: false },
          filesOpened: {
            verifiedCount: 0,
            totalCount: emptyFiles.length,
            pendingCount: emptyFiles.length,
            ratio: `0/${emptyFiles.length}`,
            files: emptyFiles,
            unmatchedReads: [],
          },
          designStarted: {
            observed: false,
            reason: "No sender claim or receiver turn has been observed.",
          },
          turnClosed: { observed: false },
        },
        lastVerifiedStage: "none",
        missingEvidence: ["sender_claim_missing", "receiver_turn_not_observed"],
        diagnosis: {
          category: "delivery_outcome_unknown",
          summary:
            "Dispatch state is uncertain and no native sender claim exists. Inspect the target chat before starting a new request; re-attaching will not resend.",
          targetChat: {
            title: req.title,
            desktopSessionId: req.desktopSessionId,
            cliSessionId: req.cliSessionId,
            cwd: req.expectedCwd,
          },
          senderPermissionMode: "default",
          permissionAssessment: {
            status: "unknown",
            detail: "No native sender claim or live metadata available for this turn.",
          },
          observerWaitExpired,
          providerDroppedAssumed: false,
          operatorAction: `Open Claude Desktop chat "${req.title}" (cliSessionId=${req.cliSessionId}) to verify whether the message arrived, or re-attach to re-check without resending.`,
          reattachCommand,
          reattachMcpTool: {
            tool: "bridge_handoff_attach",
            arguments: { handoffId: req.handoffId },
          },
        },
        sendsRecorded: 0,
      },
    };
  }

  const claim = readJsonFile(files.base) as DesignClaim;
  assert.equal(
    claim.fingerprint,
    claimFingerprint(target, req),
    "Existing Claude design request binding differs from recorded claim",
  );

  const stopInfo = readStopFile(files.stop);
  const grantRaw = existsSync(files.grant) ? shape(readJsonFile(files.grant)) : undefined;
  const grantDecision = grantRaw?.decision;
  const usedExists = existsSync(files.used);
  const sentRaw = existsSync(files.sent)
    ? z.object({ useId: safeId, providerMessageId: uuid, senderId: uuid }).strict().parse(readJsonFile(files.sent))
    : undefined;

  // Read current target metadata & inbound policy (read-only!).
  let currentPermissionMode = claim.receiver.permissionMode;
  let currentInboundPolicy = claim.receiver.inboundPolicy;
  let metaAfter = {
    completedTurns: claim.receiver.completedTurns,
    lastAssistantUuid: null as string | null,
    lastAssistantCliSessionId: null as string | null,
  };
  if (existsSync(req.metadataFile)) {
    try {
      const m = desktopMetadataSchema.parse(readJsonFile(req.metadataFile, 32 * 1024 * 1024));
      if (m.sessionId === req.desktopSessionId && m.cliSessionId === req.cliSessionId) {
        currentPermissionMode = m.permissionMode ?? currentPermissionMode;
        currentInboundPolicy = readInboundPolicy(m);
        metaAfter = {
          completedTurns: m.completedTurns,
          lastAssistantUuid: m.lastAssistantUuid ?? null,
          lastAssistantCliSessionId: m.lastAssistantCliSessionId ?? null,
        };
      }
    } catch {
      // Keep baseline metadata snapshot if mid-write.
    }
  }

  // Inspect transcript suffix after baseline (even if `.sent.json` was lost due to disconnect/crash!).
  let parsedLines: unknown[] = [];
  let transcriptIntegrityError: string | undefined;
  let incompleteTranscriptRow = false;
  if (existsSync(req.transcriptFile)) {
    try {
      const transcript = stableReadFile(req.transcriptFile, 128 * 1024 * 1024);
      if (
        transcript.bytes.length < claim.baseline.size ||
        sha(transcript.bytes.subarray(0, claim.baseline.size)) !== claim.baseline.digest
      ) {
        transcriptIntegrityError = "Historical transcript prefix changed after dispatch claim.";
      } else {
        const suffix = transcript.bytes.subarray(claim.baseline.size);
        if (suffix.length > 0) {
          if (suffix.at(-1) !== 10) {
            incompleteTranscriptRow = true;
          } else {
            const rawSuffix = suffix.toString("utf8");
            parsedLines = rawSuffix
              .trimEnd()
              .split(/\r?\n/)
              .filter((line) => line.trim().length > 0)
              .map((line) => JSON.parse(line) as unknown);
          }
        }
      }
    } catch (err) {
      transcriptIntegrityError = `Unable to read receiver transcript cleanly: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  const expectedEnvelope = buildClaudeDesignEnvelope(req.requestId, req.promptText);
  const turnAnalysis = analyzeClaudeDesignTurn({
    lines: parsedLines,
    cliSessionId: req.cliSessionId,
    desktopSessionId: req.desktopSessionId,
    expectedEnvelope,
    expectedMessageId: sentRaw?.providerMessageId,
    workspaceRoot: req.workspaceRoot,
    trackedFiles: req.files,
    completedTurnsBefore: claim.receiver.completedTurns,
    metadataAfter: metaAfter,
  });

  const effectiveMessageId = sentRaw?.providerMessageId ?? turnAnalysis.recoveredProviderMessageId;
  const senderAcceptedObserved = Boolean(sentRaw || turnAnalysis.requestVisible);
  const sendsRecorded = sentRaw || usedExists || turnAnalysis.requestVisible ? 1 : 0;

  // Determine pre-grant terminal refusal (proven unsent!).
  const isFencedPregrantRefusal =
    grantDecision === "refused" && !usedExists && !sentRaw && !turnAnalysis.requestVisible;

  const milestones: ClaudeDesignMilestones = {
    senderAccepted: {
      observed: senderAcceptedObserved,
      ...(effectiveMessageId ? { providerMessageId: effectiveMessageId } : {}),
      ...(sentRaw ? { senderId: sentRaw.senderId, toolUseId: sentRaw.useId } : {}),
      ...(!sentRaw && turnAnalysis.requestVisible ? { recoveredFromTranscript: true } : {}),
    },
    requestVisibleInReceiver: {
      observed: turnAnalysis.requestVisible,
      ...(turnAnalysis.inputRowUuid ? { inputRowUuid: turnAnalysis.inputRowUuid } : {}),
      ...(turnAnalysis.requestVisible
        ? {
            receiverCliSessionId: req.cliSessionId,
            receiverDesktopSessionId: req.desktopSessionId,
            providerMessageId: effectiveMessageId,
            turnId: turnAnalysis.turnId,
            permissionMode: turnAnalysis.receiverPermissionMode ?? currentPermissionMode,
          }
        : {}),
    },
    filesOpened: turnAnalysis.filesOpened,
    designStarted: turnAnalysis.designStarted,
    turnClosed: {
      observed: turnAnalysis.turnClosed,
      ...(turnAnalysis.turnClosed
        ? {
            providerTurnId: turnAnalysis.turnId,
            terminalAssistantUuid: turnAnalysis.terminalAssistantUuid,
            stopHookRowUuid: turnAnalysis.stopHookRowUuid,
            completedTurnsBefore: claim.receiver.completedTurns,
            completedTurnsAfter: metaAfter.completedTurns,
            answer: turnAnalysis.answer,
          }
        : {
            completedTurnsBefore: claim.receiver.completedTurns,
            completedTurnsAfter: metaAfter.completedTurns,
          }),
    },
  };

  // Compute highest verified stage.
  let lastVerifiedStage: ClaudeDesignStage = "none";
  if (isFencedPregrantRefusal) {
    lastVerifiedStage = "local_refused";
  } else if (turnAnalysis.turnClosed) {
    lastVerifiedStage = "turn_closed";
  } else if (turnAnalysis.designStarted.observed) {
    lastVerifiedStage = "design_started";
  } else if (turnAnalysis.filesOpened.verifiedCount > 0) {
    lastVerifiedStage = "files_opened";
  } else if (turnAnalysis.requestVisible) {
    lastVerifiedStage = "request_visible";
  } else if (senderAcceptedObserved) {
    lastVerifiedStage = "sender_accepted";
  }

  // Compute exact missing evidence list.
  const missingEvidence: string[] = [];
  if (!senderAcceptedObserved) missingEvidence.push("sender_acceptance_receipt");
  if (!turnAnalysis.requestVisible) missingEvidence.push("request_not_visible_in_receiver_turn");
  if (turnAnalysis.filesOpened.pendingCount > 0) {
    missingEvidence.push(
      `files_awaiting_evidence (${turnAnalysis.filesOpened.pendingCount}/${turnAnalysis.filesOpened.totalCount})`,
    );
  }
  if (!turnAnalysis.designStarted.observed) {
    missingEvidence.push("no_concrete_design_decision_or_first_output");
  }
  if (!turnAnalysis.turnClosed) {
    if (incompleteTranscriptRow) missingEvidence.push("incomplete_transcript_row");
    else missingEvidence.push("turn_not_closed_with_clean_stop_and_desktop_commit");
  }

  const permissionAssessment = assessPermissionCompatibility(
    turnAnalysis.receiverPermissionMode ?? currentPermissionMode,
    currentInboundPolicy,
    turnAnalysis.requestVisible,
    senderAcceptedObserved,
  );

  const targetChatInfo: ClaudeDeliveryDiagnosis["targetChat"] = {
    title: req.title,
    desktopSessionId: req.desktopSessionId,
    cliSessionId: req.cliSessionId,
    cwd: req.expectedCwd,
    permissionMode: turnAnalysis.receiverPermissionMode ?? currentPermissionMode,
    inboundPolicy: currentInboundPolicy,
  };

  // Classify state and diagnosis across all required distinct failure/wait modes.
  let state: ClaudeDesignObservationResult["state"];
  let diagnosis: ClaudeDeliveryDiagnosis;

  if (transcriptIntegrityError || turnAnalysis.ambiguous) {
    state = "uncertain";
    const summary = transcriptIntegrityError ?? turnAnalysis.ambiguousReason ?? "Transcript verification is ambiguous.";
    diagnosis = {
      category: "delivery_outcome_unknown",
      summary,
      targetChat: targetChatInfo,
      senderPermissionMode: "default",
      permissionAssessment,
      observerWaitExpired,
      providerDroppedAssumed: false,
      ...(stopInfo ? { providerStop: stopInfo } : {}),
      operatorAction: `Inspect Claude Desktop chat "${req.title}" (cliSessionId=${req.cliSessionId}) manually. Do not resend automatically; re-attach with ${reattachCommand}.`,
      reattachCommand,
      reattachMcpTool: { tool: "bridge_handoff_attach", arguments: { handoffId: req.handoffId } },
    };
  } else if (turnAnalysis.turnClosed) {
    state = "completed";
    const filePart = `${turnAnalysis.filesOpened.verifiedCount}/${turnAnalysis.filesOpened.totalCount} tracked files verified`;
    const designPart = turnAnalysis.designStarted.observed
      ? `design started (${turnAnalysis.designStarted.basis})`
      : "design start NOT yet evidenced (only acknowledgment/reads observed)";
    diagnosis = {
      category: "completed",
      summary: `Receiver turn closed cleanly in "${req.title}": ${filePart}; ${designPart}.`,
      targetChat: targetChatInfo,
      senderPermissionMode: "default",
      permissionAssessment,
      observerWaitExpired: false,
      providerDroppedAssumed: false,
      ...(stopInfo ? { providerStop: stopInfo } : {}),
      reattachCommand,
      reattachMcpTool: { tool: "bridge_handoff_attach", arguments: { handoffId: req.handoffId } },
    };
  } else if (turnAnalysis.requestVisible && turnAnalysis.turnInterrupted) {
    state = "failed";
    diagnosis = {
      category: "delivery_outcome_unknown",
      summary: turnAnalysis.interruptionReason ?? "Receiver turn was interrupted before completion.",
      targetChat: targetChatInfo,
      senderPermissionMode: "default",
      permissionAssessment,
      observerWaitExpired,
      providerDroppedAssumed: false,
      ...(stopInfo ? { providerStop: stopInfo } : {}),
      operatorAction: `Open Claude Desktop chat "${req.title}" (cliSessionId=${req.cliSessionId}) to inspect the interrupted turn. Re-attach with ${reattachCommand} without resending.`,
      reattachCommand,
      reattachMcpTool: { tool: "bridge_handoff_attach", arguments: { handoffId: req.handoffId } },
    };
  } else if (turnAnalysis.requestVisible) {
    state = "pending";
    const filePart = `${turnAnalysis.filesOpened.verifiedCount}/${turnAnalysis.filesOpened.totalCount} files opened`;
    const designPart = turnAnalysis.designStarted.observed
      ? `design started (${turnAnalysis.designStarted.basis})`
      : "awaiting concrete design decision or first output";
    diagnosis = {
      category: "receiver_turn_in_progress",
      summary: `Request is visible in "${req.title}" (turn in progress): ${filePart}; ${designPart}; awaiting clean turn closure.`,
      targetChat: targetChatInfo,
      senderPermissionMode: "default",
      permissionAssessment,
      observerWaitExpired,
      providerDroppedAssumed: false,
      ...(stopInfo ? { providerStop: stopInfo } : {}),
      operatorAction: `No resend needed. Continue working and re-attach later via ${reattachCommand}.`,
      reattachCommand,
      reattachMcpTool: { tool: "bridge_handoff_attach", arguments: { handoffId: req.handoffId } },
    };
  } else if (isFencedPregrantRefusal) {
    // Distinguish explicit provider rejection/timeout BEFORE SendMessage grant vs local pre-send refusal.
    if (stopInfo && PROVIDER_EXPLICIT_REJECT_REASONS.has(stopInfo.reason)) {
      state = "refused";
      diagnosis = {
        category: "provider_explicit_rejection",
        summary: `Provider explicitly rejected the sender before message dispatch [${stopInfo.lastStage}/${stopInfo.reason}]. Zero messages were sent.`,
        targetChat: targetChatInfo,
        senderPermissionMode: "default",
        permissionAssessment,
        observerWaitExpired: false,
        providerDroppedAssumed: false,
        providerStop: stopInfo,
        operatorAction: `Check Claude authentication/rate/access state for sender and target chat "${req.title}" (cliSessionId=${req.cliSessionId}) before initiating a fresh request.`,
        reattachCommand,
        reattachMcpTool: { tool: "bridge_handoff_attach", arguments: { handoffId: req.handoffId } },
      };
    } else if (stopInfo && PROVIDER_TIMEOUT_REASONS.has(stopInfo.reason)) {
      state = "refused";
      diagnosis = {
        category: "provider_reported_timeout",
        summary: `Provider reported a timeout before SendMessage was granted [${stopInfo.lastStage}/${stopInfo.reason}]. Zero messages were sent.`,
        targetChat: targetChatInfo,
        senderPermissionMode: "default",
        permissionAssessment,
        observerWaitExpired: false,
        providerDroppedAssumed: false,
        providerStop: stopInfo,
        operatorAction: `Verify Claude CLI connectivity and target chat "${req.title}" (cliSessionId=${req.cliSessionId}); original dispatch was fenced unsent.`,
        reattachCommand,
        reattachMcpTool: { tool: "bridge_handoff_attach", arguments: { handoffId: req.handoffId } },
      };
    } else {
      state = "refused";
      const stopTag = stopInfo ? ` [${stopInfo.lastStage}/${stopInfo.reason}]` : "";
      const isLocal = !stopInfo || LOCAL_PRE_SEND_STOP_REASONS.has(stopInfo.reason);
      diagnosis = {
        category: isLocal ? "local_pre_send_refusal" : "local_pre_send_refusal",
        summary: `Claude sender stopped before authorization grant; exclusive dispatch gate is sealed unsent${stopTag}.`,
        targetChat: targetChatInfo,
        senderPermissionMode: "default",
        permissionAssessment,
        observerWaitExpired: false,
        providerDroppedAssumed: false,
        ...(stopInfo ? { providerStop: stopInfo } : {}),
        operatorAction: `Verify target chat "${req.title}" (sessionId=${req.desktopSessionId}, cliSessionId=${req.cliSessionId}, cwd=${req.expectedCwd}) is open, uniquely titled, and idle before creating a new request.`,
        reattachCommand,
        reattachMcpTool: { tool: "bridge_handoff_attach", arguments: { handoffId: req.handoffId } },
      };
    }
  } else if (!sentRaw && stopInfo && PROVIDER_EXPLICIT_REJECT_REASONS.has(stopInfo.reason)) {
    // Provider explicitly returned SendMessage rejection/error after grant was consumed.
    state = "refused";
    diagnosis = {
      category: "provider_explicit_rejection",
      summary: `Provider explicitly rejected SendMessage delivery to "${req.title}" [${stopInfo.lastStage}/${stopInfo.reason}].`,
      targetChat: targetChatInfo,
      senderPermissionMode: "default",
      permissionAssessment,
      observerWaitExpired: false,
      providerDroppedAssumed: false,
      providerStop: stopInfo,
      operatorAction: `Inspect target chat "${req.title}" (cliSessionId=${req.cliSessionId}) and its inbound message policy (crossSessionInbound) without broadening global permissions.`,
      reattachCommand,
      reattachMcpTool: { tool: "bridge_handoff_attach", arguments: { handoffId: req.handoffId } },
    };
  } else if (!sentRaw && stopInfo && PROVIDER_TIMEOUT_REASONS.has(stopInfo.reason)) {
    state = "uncertain";
    diagnosis = {
      category: "provider_reported_timeout",
      summary: `Provider reported a timeout while delivering to "${req.title}" [${stopInfo.lastStage}/${stopInfo.reason}]. Do not auto-resend; observe the original handoff.`,
      targetChat: targetChatInfo,
      senderPermissionMode: "default",
      permissionAssessment,
      observerWaitExpired,
      providerDroppedAssumed: false,
      providerStop: stopInfo,
      operatorAction: `Check Claude Desktop chat "${req.title}" (cliSessionId=${req.cliSessionId}) for a held or delayed message, then re-attach with ${reattachCommand} without resending.`,
      reattachCommand,
      reattachMcpTool: { tool: "bridge_handoff_attach", arguments: { handoffId: req.handoffId } },
    };
  } else if (sentRaw) {
    // Sender accepted (`providerMessageId` recorded), but the message is NOT yet visible in receiver transcript!
    state = "pending";
    if (permissionAssessment.status === "observed_mismatch") {
      diagnosis = {
        category: "observed_permission_mismatch",
        summary: `Sender accepted message ${sentRaw.providerMessageId} for "${req.title}", but it has not appeared in the receiver transcript yet. ${permissionAssessment.detail}`,
        targetChat: targetChatInfo,
        senderPermissionMode: "default",
        permissionAssessment,
        observerWaitExpired,
        providerDroppedAssumed: false,
        ...(stopInfo ? { providerStop: stopInfo } : {}),
        operatorAction:
          currentInboundPolicy === "refuse"
            ? `Chat "${req.title}" (cliSessionId=${req.cliSessionId}) has crossSessionInbound="refuse". Review that chat's per-session setting if you want it to accept peer messages (do not broaden global permissions), and re-attach with ${reattachCommand}.`
            : `Open Claude Desktop chat "${req.title}" (cliSessionId=${req.cliSessionId}) to check for a held inbound-message approval prompt (caused by ${currentInboundPolicy === "hold" ? 'crossSessionInbound="hold"' : `${currentPermissionMode} vs prompting sender`}). Approve only if intended — do not broaden global permissions — then re-attach with ${reattachCommand}.`,
        reattachCommand,
        reattachMcpTool: { tool: "bridge_handoff_attach", arguments: { handoffId: req.handoffId } },
      };
    } else {
      diagnosis = {
        category: "awaiting_receiver_delivery",
        summary: `Sender accepted message ${sentRaw.providerMessageId} for "${req.title}", but the request has not appeared in the receiver transcript yet${observerWaitExpired ? " (observer wait budget elapsed; provider drop is NOT assumed)" : ""}.`,
        targetChat: targetChatInfo,
        senderPermissionMode: "default",
        permissionAssessment,
        observerWaitExpired,
        providerDroppedAssumed: false,
        ...(stopInfo ? { providerStop: stopInfo } : {}),
        operatorAction: `Do not resend. Check Claude Desktop chat "${req.title}" (cliSessionId=${req.cliSessionId}) for queued work or a possible inbound approval prompt, then re-attach via ${reattachCommand}.`,
        reattachCommand,
        reattachMcpTool: { tool: "bridge_handoff_attach", arguments: { handoffId: req.handoffId } },
      };
    }
  } else if (!usedExists && !grantRaw && !stopInfo && Date.now() < claim.deadline) {
    // Another coordinator process currently owns this active pre-grant sender before its deadline.
    // Stay pending without marking the SQLite turn uncertain or interfering with its claimDispatch!
    state = "pending";
    diagnosis = {
      category: "awaiting_receiver_delivery",
      summary: `Sender dispatch for "${req.title}" is currently in progress in the owning coordinator; observing without duplicating dispatch.`,
      targetChat: targetChatInfo,
      senderPermissionMode: "default",
      permissionAssessment,
      observerWaitExpired,
      providerDroppedAssumed: false,
      operatorAction: `Do not resend. Re-attach via ${reattachCommand} to inspect delivery progress.`,
      reattachCommand,
      reattachMcpTool: { tool: "bridge_handoff_attach", arguments: { handoffId: req.handoffId } },
    };
  } else {
    // No `.sent.json`, no transcript visibility, no pre-grant refusal fence: delivery outcome is genuinely UNKNOWN!
    state = "uncertain";
    const stopTag = stopInfo ? ` [${stopInfo.lastStage}/${stopInfo.reason}]` : "";
    diagnosis = {
      category: "delivery_outcome_unknown",
      summary: `Delivery outcome for "${req.title}" is unknown${stopTag}: dispatch crossed the grant boundary without a confirmed provider receipt or receiver transcript entry. Automatic retry is blocked.`,
      targetChat: targetChatInfo,
      senderPermissionMode: "default",
      permissionAssessment,
      observerWaitExpired,
      providerDroppedAssumed: false,
      ...(stopInfo ? { providerStop: stopInfo } : {}),
      operatorAction: `Open Claude Desktop chat "${req.title}" (cliSessionId=${req.cliSessionId}) to check whether the message arrived or is waiting for approval, then re-attach via ${reattachCommand} (re-attaching never resends).`,
      reattachCommand,
      reattachMcpTool: { tool: "bridge_handoff_attach", arguments: { handoffId: req.handoffId } },
    };
  }

  return {
    state,
    ...(effectiveMessageId ? { providerMessageId: effectiveMessageId } : {}),
    ...(turnAnalysis.turnId ? { providerTurnId: turnAnalysis.turnId } : {}),
    ...(turnAnalysis.answer !== undefined ? { answer: turnAnalysis.answer } : {}),
    reason: diagnosis.summary,
    observed: {
      target: {
        desktopSessionId: req.desktopSessionId,
        cliSessionId: req.cliSessionId,
        title: req.title,
        cwd: req.expectedCwd,
        parentId: req.parentSessionId,
        rootId: req.rootSessionId,
        permissionMode: turnAnalysis.receiverPermissionMode ?? currentPermissionMode,
        inboundPolicy: currentInboundPolicy,
      },
      requestId: req.requestId,
      handoffId: req.handoffId,
      turnId: req.turnId,
      turnNumber: req.turnNumber,
      milestones,
      lastVerifiedStage,
      missingEvidence,
      diagnosis,
      sendsRecorded,
    },
  };
}

/**
 * Verifies the live Claude Desktop Code target immediately before dispatch and sends the request
 * at most once through Claude's local peer messaging (`ListAgents` + `SendMessage`), using zero
 * window activation, keyboard, mouse, or clipboard automation.
 */
export async function sendClaudeDesignTask(
  target: ClaudeDesktopTargetConfig,
  req: ClaudeDesignSendRequest,
  beforeDispatch: () => void | Promise<void>,
  options: { configPath?: string } = {},
): Promise<ClaudeDesignObservationResult> {
  mkdirSync(req.controlDirectory, { recursive: true });
  const files = controlFiles(req);

  // Never send a second message if a claim file already exists for this turn!
  if (existsSync(files.base)) {
    return observeClaudeDesignTask(target, req, { configPath: options.configPath });
  }

  // Re-verify live identity, workspace, uniqueness, and idle state right before creating claim.
  const receiver = verifyLiveTargetForClaim(target, req);

  const transcript = stableReadFile(req.transcriptFile, 128 * 1024 * 1024);
  if (transcript.bytes.length > 0 && transcript.bytes.at(-1) !== 10) {
    throw new BridgeError(
      "TARGET_UNAVAILABLE",
      "Receiver transcript has an incomplete trailing row; refusing dispatch until idle.",
    );
  }
  const marker = `[clawhandoff-message:${req.requestId}]`;
  if (transcript.bytes.includes(marker)) {
    throw new BridgeError(
      "INVALID_CONTRACT_CONFLICT",
      `Request marker "${marker}" already exists in receiver transcript; refusing duplicate send.`,
    );
  }

  const start = Date.now();
  const timeoutMs = target.senderTimeoutMs ?? 60_000;
  const senderId = randomUUID();
  const claim: DesignClaim = {
    version: 1,
    target: {
      targetId: target.targetId,
      executable: target.executable,
      ...(target.executableArgs ? { executableArgs: target.executableArgs } : {}),
      ...(target.executableSha256 ? { executableSha256: target.executableSha256 } : {}),
      sessionDirectory: target.sessionDirectory,
      transcriptDirectories: target.transcriptDirectories,
      allowedSessionIds: target.allowedSessionIds,
      ...(target.rpcTimeoutMs ? { rpcTimeoutMs: target.rpcTimeoutMs } : {}),
    },
    req,
    fingerprint: claimFingerprint(target, req),
    senderId,
    start,
    deadline: start + timeoutMs,
    coordinator: { pid: process.pid, birth: windowsProcessBirth(process.pid) },
    receiver,
    baseline: {
      size: transcript.bytes.length,
      digest: sha(transcript.bytes),
      identity: transcript.identity,
    },
  };

  try {
    writeOnce(files.base, claim);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") {
      return observeClaudeDesignTask(target, req, { configPath: options.configPath });
    }
    throw e;
  }

  const hookCommand = {
    type: "command",
    command: process.execPath,
    args: [here, "--sender-hook", files.base],
    timeout: 40,
    onFailure: "block",
  };
  try {
    writeOnce(files.senderSettings, {
      hooks: {
        PreToolUse: [{ hooks: [hookCommand] }],
        PostToolUse: [{ matcher: "ListAgents|SendMessage", hooks: [hookCommand] }],
      },
    });
  } catch {
    recordStop(files, "settings_write_failed");
    fenceClaudePregrant(files, claim, { state: "never-started" });
    return observeClaudeDesignTask(target, req, { configPath: options.configPath });
  }

  const senderArgs = [
    ...(target.executableArgs ?? []),
    "--print",
    "--verbose",
    "--output-format",
    "stream-json",
    "--setting-sources",
    "",
    "--settings",
    files.senderSettings,
    "--disable-slash-commands",
    "--strict-mcp-config",
    "--no-chrome",
    "--no-session-persistence",
    ...claudeSenderPermissions(),
    "--session-id",
    senderId,
    "--max-turns",
    "3",
    "--tools",
    "ListAgents,SendMessage",
    "--allowedTools",
    "ListAgents,SendMessage",
  ];

  let sender: ReturnType<typeof spawn>;
  try {
    sender = spawn(target.executable, senderArgs, {
      cwd: req.controlDirectory,
      windowsHide: true,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch {
    recordStop(files, "spawn_failed");
    fenceClaudePregrant(files, claim, { state: "never-started" });
    return observeClaudeDesignTask(target, req, { configPath: options.configPath });
  }

  let senderFailure = false;
  let closed = false;
  const stream = new ClaudeSenderOutput(senderId);
  const fail = (stopReason: ClaudeSenderStopReason) => {
    senderFailure = true;
    recordStop(files, stopReason, stream.initialized);
  };

  const done = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((res) => {
    sender.on("error", () => fail("spawn_failed"));
    sender.once("close", (code, signal) => {
      closed = true;
      res({ code, signal });
    });
  });

  sender.stdin!.on("error", () => fail("pipe_error"));
  sender.stdout!.on("error", () => fail("pipe_error"));
  sender.stderr!.on("data", (chunk: Buffer) => stream.acceptStderr(chunk));
  sender.stderr!.on("error", () => {});

  const envelopeText = buildClaudeDesignEnvelope(req.requestId, req.promptText);
  sender.stdin!.end(
    "Use ListAgents once locally. Address only the idle local Claude Desktop session " +
      JSON.stringify(req.title) +
      " using its full name plus [discriminator]. Use SendMessage once, type message, recipient_kind name, notify_when_idle true, exact full address in to and recipient. " +
      "Set summary to " +
      JSON.stringify(`Clawhandoff ${req.requestId}`) +
      " and both message and content to " +
      JSON.stringify(envelopeText) +
      ". Do not retry or contact anyone else.",
  );

  let granted = false;
  const output = createInterface({ input: sender.stdout! });
  output.on("error", () => fail("pipe_error"));
  output.on("line", (line) => {
    try {
      stream.accept(line, (useId, providerMessageId) => {
        assert.deepEqual(readJsonFile(files.used), {
          fingerprint: claim.fingerprint,
          useId,
        });
        recordSendReceipt(files.sent, { useId, providerMessageId, senderId });
      });
    } catch (error) {
      fail(error instanceof ClaudeSenderCheckError ? error.reason : "invalid_event");
    }
  });

  let sendError: unknown;
  try {
    while (!closed && !senderFailure && Date.now() < claim.deadline) {
      if (!granted && existsSync(files.intent)) {
        const intent = z
          .object({ fingerprint: digest, useId: safeId })
          .strict()
          .parse(readJsonFile(files.intent));
        assert.equal(intent.fingerprint, claim.fingerprint);
        // Re-verify live target identity one last time right before claiming & granting!
        verifyLiveTargetForClaim(target, req, receiver);
        checkAges(claim.start, claim.deadline);
        await beforeDispatch();
        checkAges(claim.start, claim.deadline);
        writeOnce(files.grant, { decision: "grant", ...intent });
        granted = true;
      }
      await delay(50);
    }
  } catch (err) {
    const stopReason: ClaudeSenderStopReason =
      Date.now() >= claim.deadline ? "deadline_expired" : "receiver_changed";
    recordStop(files, stopReason, stream.initialized);
    sendError = err;
  } finally {
    if (!closed && !senderFailure && !sendError && Date.now() >= claim.deadline) {
      recordStop(files, "deadline_expired", stream.initialized);
    }
    if (!closed) {
      try {
        sender.kill();
      } catch {
        // Ignore already-closed child.
      }
    }
    const { code, signal } = await done;
    output.close();
    if (!existsSync(files.sent)) {
      const sig =
        signal === "SIGTERM" ||
        signal === "SIGKILL" ||
        signal === "SIGINT" ||
        signal === "SIGABRT"
          ? signal
          : "OTHER";
      recordStop(files, signal ? "process_signaled" : stream.stoppedReason(code), stream.initialized, {
        exitCode: code,
        ...(signal ? { signal: sig } : {}),
      });
    }
    if (!granted) {
      fenceClaudePregrant(files, claim, { state: "observed-close", code });
    }
  }

  return observeClaudeDesignTask(target, req, { configPath: options.configPath });
}

export function compileClaudeDesignPrompt(params: {
  handoffId: string;
  requestId: string;
  brief: string;
  workspaceRoot: string;
  files: NormalizedDesignFile[];
  acceptanceCriteria?: string[];
}): string {
  const fileLines = params.files.map((f, idx) => {
    const kindLabel =
      f.kind === "html"
        ? "HTML source (note: reading source is distinct from rendering in browser)"
        : f.kind === "image"
          ? "image"
          : f.kind === "brief"
            ? "brief"
            : "file";
    const labelSuffix = f.label ? ` — ${f.label}` : "";
    return `${idx + 1}. [${kindLabel}] ${f.canonicalPath}${labelSuffix}`;
  });

  const sections = [
    `Design Handoff Task (handoffId: ${params.handoffId}, requestId: ${params.requestId})`,
    `Workspace Root: ${params.workspaceRoot}`,
    "",
    "Brief:",
    params.brief.trim(),
    "",
    "Local Files to Inspect (open each path directly with Read; no binary upload is attached):",
    ...(fileLines.length > 0 ? fileLines : ["(none specified)"]),
    "",
    "Progress & Output Expectations:",
    "- Open the relevant files above with Read before making design decisions.",
    "- Do not reply with only an acknowledgment (e.g. 'received'/'starting') as your complete design response; once you begin designing, state your concrete design decision (for example, which element moves where and why) or produce your first concrete output file.",
    "- Optional machine-readable decision block: ```design-decision\\n{\"decisions\":[{\"element\":\"...\",\"action\":\"...\",\"from\":\"...\",\"to\":\"...\",\"rationale\":\"...\"}]}\\n```",
  ];

  if (params.acceptanceCriteria && params.acceptanceCriteria.length > 0) {
    sections.push(
      "",
      "Acceptance Criteria:",
      ...params.acceptanceCriteria.map((c) => `- ${c}`),
    );
  }
  return sections.join("\n");
}

// Standalone hook entrypoint invoked by Claude Code when running the headless sender.
if (process.argv[1] && resolve(process.argv[1]) === here) {
  const command = process.argv[2];
  if (command !== "--sender-hook") {
    process.exitCode = 2;
  } else {
    runSenderHook().catch(() => {
      process.stderr.write("Clawhandoff refused an unverified Claude design sender operation.\n");
      process.exitCode = 2;
    });
  }
}
