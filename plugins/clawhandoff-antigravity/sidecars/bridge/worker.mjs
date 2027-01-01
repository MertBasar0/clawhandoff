#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  watch,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const DEFAULT_SIDECAR_ID = "clawhandoff-antigravity/bridge";
const DISPATCH_ID_RE = /^[A-Za-z0-9._-]{8,128}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256_RE = /^[a-f0-9]{64}$/;
const MAX_REQUEST_FILE_BYTES = 512 * 1024;
const MAX_PROMPT_BYTES = 256 * 1024;
const RETENTION_MS = 24 * 60 * 60 * 1_000;

function sha256Utf8(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function isRegularFile(filePath) {
  try {
    const st = lstatSync(filePath);
    return st.isFile() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function writeAtomicJson(filePath, payload) {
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

  let lastErr;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      renameSync(tmpPath, filePath);
      return;
    } catch (err) {
      lastErr = err;
      const code = err && typeof err === "object" ? err.code : undefined;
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
    // Ignore cleanup failure.
  }
  throw lastErr;
}

function parseWindowsAgentApiWrapper(wrapperPath) {
  try {
    const st = lstatSync(wrapperPath);
    if (!st.isFile() || st.isSymbolicLink() || st.size > 8_192) return null;
    const lines = readFileSync(wrapperPath, "utf8")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !/^@?echo\s+off$/i.test(line) && !/^rem\b/i.test(line));
    if (lines.length !== 1) return null;
    const match = /^"([^"]+\.exe)"\s+agentapi\s+%\*$/i.exec(lines[0]);
    if (!match) return null;
    const exePath = match[1];
    if (!isAbsolute(exePath) || !isRegularFile(exePath)) return null;
    return {
      executable: exePath,
      prefixArgs: ["agentapi"],
      source: wrapperPath,
    };
  } catch {
    return null;
  }
}

export function resolveAgentApiInvoker(env = process.env, platform = process.platform) {
  const overrideExe = env.CLAWHANDOFF_AGENTAPI_EXECUTABLE;
  if (overrideExe) {
    if (!isAbsolute(overrideExe) || !isRegularFile(overrideExe)) {
      return null;
    }
    let prefixArgs = [];
    if (env.CLAWHANDOFF_AGENTAPI_PREFIX_ARGS) {
      try {
        const parsed = JSON.parse(env.CLAWHANDOFF_AGENTAPI_PREFIX_ARGS);
        if (Array.isArray(parsed) && parsed.every((item) => typeof item === "string")) {
          prefixArgs = parsed;
        }
      } catch {
        return null;
      }
    }
    return {
      executable: overrideExe,
      prefixArgs,
      source: "env:CLAWHANDOFF_AGENTAPI_EXECUTABLE",
    };
  }

  const pathDirs = (env.PATH ?? env.Path ?? "")
    .split(delimiter)
    .map((entry) => entry.trim())
    .filter(Boolean);
  const fallbackBin = join(homedir(), ".gemini", "antigravity", "bin");
  if (!pathDirs.includes(fallbackBin)) {
    pathDirs.push(fallbackBin);
  }

  for (const dir of pathDirs) {
    if (platform === "win32") {
      const exeCandidate = join(dir, "agentapi.exe");
      if (isRegularFile(exeCandidate)) {
        return { executable: exeCandidate, prefixArgs: [], source: exeCandidate };
      }
      for (const wrapperName of ["agentapi.bat", "agentapi.cmd"]) {
        const wrapperCandidate = join(dir, wrapperName);
        if (isRegularFile(wrapperCandidate)) {
          const parsed = parseWindowsAgentApiWrapper(wrapperCandidate);
          if (parsed) return parsed;
        }
      }
    } else {
      const posixCandidate = join(dir, "agentapi");
      if (isRegularFile(posixCandidate)) {
        return { executable: posixCandidate, prefixArgs: [], source: posixCandidate };
      }
    }
  }
  return null;
}

function safeUnlink(filePath) {
  try {
    unlinkSync(filePath);
  } catch {
    // Ignore ENOENT or transient races.
  }
}

export function ensureSpoolDirs(dataDir) {
  const requestsDir = join(dataDir, "requests");
  const claimsDir = join(dataDir, "claims");
  const resultsDir = join(dataDir, "results");
  mkdirSync(requestsDir, { recursive: true });
  mkdirSync(claimsDir, { recursive: true });
  mkdirSync(resultsDir, { recursive: true });
  return { requestsDir, claimsDir, resultsDir };
}

export function writeSidecarHeartbeat({
  dataDir,
  sidecarId = DEFAULT_SIDECAR_ID,
  startedAtMs,
  nowMs = Date.now(),
  invoker,
}) {
  const payload = {
    schemaVersion: 1,
    sidecarId,
    pid: process.pid,
    platform: process.platform,
    startedAtMs,
    updatedAtMs: nowMs,
    agentApiAvailable: Boolean(invoker),
    ...(invoker ? { agentApiSource: invoker.source } : {}),
  };
  writeAtomicJson(join(dataDir, "heartbeat.json"), payload);
  return payload;
}

export function pruneOldSpoolEntries(dataDir, nowMs = Date.now(), retentionMs = RETENTION_MS) {
  const { claimsDir, resultsDir } = ensureSpoolDirs(dataDir);
  for (const dir of [claimsDir, resultsDir]) {
    let names = [];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const fullPath = join(dir, name);
      try {
        const st = lstatSync(fullPath);
        if (st.isFile() && !st.isSymbolicLink() && nowMs - st.mtimeMs > retentionMs) {
          safeUnlink(fullPath);
        }
      } catch {
        // Ignore concurrent removals.
      }
    }
  }
}

function readRegularJson(filePath, maxBytes) {
  const st = lstatSync(filePath);
  if (!st.isFile() || st.isSymbolicLink() || st.size > maxBytes) {
    throw new Error("Invalid or oversized JSON file.");
  }
  const raw = readFileSync(filePath, "utf8");
  return JSON.parse(raw);
}

export function processSpoolOnce({
  dataDir,
  sidecarId = DEFAULT_SIDECAR_ID,
  env = process.env,
  nowFn = () => Date.now(),
}) {
  const { requestsDir, claimsDir, resultsDir } = ensureSpoolDirs(dataDir);
  let entries = [];
  try {
    entries = readdirSync(requestsDir)
      .filter((name) => name.endsWith(".json") && !name.startsWith("."))
      .sort();
  } catch {
    return 0;
  }

  let processed = 0;
  for (const fileName of entries) {
    const dispatchId = fileName.slice(0, -5);
    const reqPath = join(requestsDir, fileName);
    if (!DISPATCH_ID_RE.test(dispatchId)) {
      safeUnlink(reqPath);
      continue;
    }
    const claimPath = join(claimsDir, `${dispatchId}.json`);
    const resPath = join(resultsDir, `${dispatchId}.json`);

    if (existsSync(resPath)) {
      safeUnlink(reqPath);
      continue;
    }

    let request;
    try {
      request = readRegularJson(reqPath, MAX_REQUEST_FILE_BYTES);
    } catch (err) {
      const now = nowFn();
      writeAtomicJson(resPath, {
        schemaVersion: 1,
        dispatchId,
        sidecarId,
        status: "invalid_request",
        sent: false,
        attemptedAtMs: now,
        returnedAtMs: now,
        workerPid: process.pid,
        error: err instanceof Error ? err.message : "Malformed request JSON.",
      });
      safeUnlink(reqPath);
      processed += 1;
      continue;
    }

    const validShape =
      request &&
      typeof request === "object" &&
      request.schemaVersion === 1 &&
      request.dispatchId === dispatchId &&
      typeof request.conversationId === "string" &&
      UUID_RE.test(request.conversationId) &&
      typeof request.prompt === "string" &&
      request.prompt.length > 0 &&
      Buffer.byteLength(request.prompt, "utf8") <= MAX_PROMPT_BYTES &&
      typeof request.promptSha256 === "string" &&
      SHA256_RE.test(request.promptSha256) &&
      sha256Utf8(request.prompt) === request.promptSha256 &&
      typeof request.expiresAtMs === "number" &&
      Number.isFinite(request.expiresAtMs);

    if (!validShape) {
      const now = nowFn();
      writeAtomicJson(resPath, {
        schemaVersion: 1,
        dispatchId,
        conversationId: typeof request?.conversationId === "string" ? request.conversationId : "",
        sidecarId,
        status: "invalid_request",
        sent: false,
        attemptedAtMs: now,
        returnedAtMs: now,
        workerPid: process.pid,
        error: "Dispatch request failed schema or SHA-256 integrity validation.",
      });
      safeUnlink(reqPath);
      processed += 1;
      continue;
    }

    // At-most-once guard across worker restarts: if a claim already exists without a result,
    // never replay agentapi send-message.
    if (existsSync(claimPath)) {
      let claimedAtMs = nowFn();
      try {
        const priorClaim = readRegularJson(claimPath, 8_192);
        if (typeof priorClaim?.claimedAtMs === "number") {
          claimedAtMs = priorClaim.claimedAtMs;
        }
      } catch {
        // Keep fallback timestamp.
      }
      writeAtomicJson(resPath, {
        schemaVersion: 1,
        dispatchId,
        conversationId: request.conversationId,
        sidecarId,
        status: "uncertain_after_claim",
        attemptedAtMs: claimedAtMs,
        returnedAtMs: nowFn(),
        workerPid: process.pid,
        error:
          "Sidecar restarted after claiming dispatch before agentapi completion was recorded; refusing replay.",
      });
      safeUnlink(reqPath);
      processed += 1;
      continue;
    }

    const preClaimNow = nowFn();
    if (preClaimNow >= request.expiresAtMs) {
      writeAtomicJson(resPath, {
        schemaVersion: 1,
        dispatchId,
        conversationId: request.conversationId,
        sidecarId,
        status: "expired_before_send",
        sent: false,
        attemptedAtMs: preClaimNow,
        returnedAtMs: preClaimNow,
        workerPid: process.pid,
        error: "Dispatch expired in queue before sidecar claimed it.",
      });
      safeUnlink(reqPath);
      processed += 1;
      continue;
    }

    const invoker = resolveAgentApiInvoker(env);
    if (!invoker) {
      writeAtomicJson(resPath, {
        schemaVersion: 1,
        dispatchId,
        conversationId: request.conversationId,
        sidecarId,
        status: "agentapi_unavailable",
        sent: false,
        attemptedAtMs: preClaimNow,
        returnedAtMs: preClaimNow,
        workerPid: process.pid,
        error: "agentapi executable could not be resolved on sidecar PATH.",
      });
      safeUnlink(reqPath);
      processed += 1;
      continue;
    }

    const attemptedAtMs = nowFn();
    try {
      const claimFd = openSync(claimPath, "wx", 0o600);
      try {
        writeFileSync(
          claimFd,
          JSON.stringify({
            dispatchId,
            conversationId: request.conversationId,
            claimedAtMs: attemptedAtMs,
            workerPid: process.pid,
          }) + "\n",
          "utf8",
        );
        fsyncSync(claimFd);
      } finally {
        closeSync(claimFd);
      }
    } catch (err) {
      if (err && typeof err === "object" && err.code === "EEXIST") {
        continue;
      }
      throw err;
    }

    const remainingMs = Math.max(2_000, Math.min(15_000, request.expiresAtMs - nowFn()));
    const spawnRes = spawnSync(
      invoker.executable,
      [...invoker.prefixArgs, "send-message", request.conversationId, request.prompt],
      {
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        encoding: "utf8",
        timeout: remainingMs,
        env,
      },
    );
    const returnedAtMs = nowFn();
    const ok = !spawnRes.error && spawnRes.status === 0;
    const stderrPreview =
      typeof spawnRes.stderr === "string" && spawnRes.stderr.trim()
        ? spawnRes.stderr.trim().slice(0, 1_000)
        : undefined;

    writeAtomicJson(resPath, {
      schemaVersion: 1,
      dispatchId,
      conversationId: request.conversationId,
      sidecarId,
      status: ok ? "ok" : "send_failed",
      attemptedAtMs,
      returnedAtMs,
      exitCode: spawnRes.status,
      ...(spawnRes.signal ? { signal: spawnRes.signal } : {}),
      ...(spawnRes.error ? { spawnError: spawnRes.error.message } : {}),
      ...(stderrPreview ? { stderr: stderrPreview } : {}),
      workerPid: process.pid,
    });
    safeUnlink(reqPath);
    processed += 1;
  }

  return processed;
}

export function startSidecarDaemon({
  dataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR,
  sidecarId = process.env.CLAWHANDOFF_SIDECAR_ID ?? DEFAULT_SIDECAR_ID,
  env = process.env,
  heartbeatIntervalMs = 5_000,
  pollIntervalMs = 250,
} = {}) {
  if (!dataDir || !isAbsolute(dataDir)) {
    throw new Error(
      "ANTIGRAVITY_EXECUTABLE_DATA_DIR must be set to an absolute sidecar data directory.",
    );
  }
  const { requestsDir } = ensureSpoolDirs(dataDir);
  const startedAtMs = Date.now();
  let busy = false;
  let closed = false;

  const refreshHeartbeat = () => {
    if (closed) return;
    const invoker = resolveAgentApiInvoker(env);
    writeSidecarHeartbeat({
      dataDir,
      sidecarId,
      startedAtMs,
      nowMs: Date.now(),
      invoker,
    });
  };

  const drain = () => {
    if (closed || busy) return;
    busy = true;
    try {
      processSpoolOnce({ dataDir, sidecarId, env });
    } finally {
      busy = false;
    }
  };

  refreshHeartbeat();
  pruneOldSpoolEntries(dataDir);
  drain();

  let watcher = null;
  try {
    watcher = watch(requestsDir, () => {
      drain();
    });
  } catch {
    // Polling loop covers environments where fs.watch is unavailable.
  }

  const pollTimer = setInterval(drain, pollIntervalMs);
  const heartbeatTimer = setInterval(refreshHeartbeat, heartbeatIntervalMs);
  const pruneTimer = setInterval(() => {
    if (!closed) pruneOldSpoolEntries(dataDir);
  }, 60 * 60 * 1_000);
  pruneTimer.unref?.();

  const stop = () => {
    if (closed) return;
    closed = true;
    clearInterval(pollTimer);
    clearInterval(heartbeatTimer);
    clearInterval(pruneTimer);
    try {
      watcher?.close();
    } catch {
      // Ignore watcher close errors.
    }
  };

  return { stop, drain, refreshHeartbeat };
}

const isMain =
  Boolean(process.argv[1]) &&
  pathToFileURL(fileURLToPath(import.meta.url)).href === pathToFileURL(process.argv[1]).href;

if (isMain) {
  try {
    const daemon = startSidecarDaemon();
    const handleExit = () => {
      daemon.stop();
      process.exit(0);
    };
    process.once("SIGINT", handleExit);
    process.once("SIGTERM", handleExit);
  } catch (err) {
    const msg = err instanceof Error ? err.stack ?? err.message : String(err);
    process.stderr.write(`[clawhandoff-antigravity/bridge] fatal: ${msg}\n`);
    process.exit(1);
  }
}
