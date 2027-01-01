import { createHash } from "node:crypto";
import { resolve } from "node:path";
import type { BridgeTargetConfig, TargetTransport } from "./types.js";
import { normalizeA2ABaseUrl, parseBrowserSessionRoute } from "./config.js";

export function inferTransportFromSessionKey(remoteSessionKey?: string): TargetTransport {
  const key = remoteSessionKey ?? "";
  if (key.startsWith("antigravity-desktop:")) return "antigravity-desktop";
  if (key.startsWith("desktop:")) return "desktop";
  if (key.startsWith("claude-cli:")) return "claude-cli";
  if (key.startsWith("browser:")) return "browser";
  if (key.startsWith("a2a:")) return "a2a";
  if (key.startsWith("codex:")) return "codex";
  if (key.startsWith("acpx:")) return "acpx";
  if (key.startsWith("acp:")) return "acp";
  return "gateway";
}

export function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, v]) => v !== undefined)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => [k, canonical(v)]),
    );
  }
  return value;
}

/** Pin executable/arguments, workspace, transport, permission policy and endpoint, not secret values. */
export function targetFingerprint(target: BridgeTargetConfig): string {
  const normalized = { ...target, transport: target.transport ?? "gateway" } as Record<string, unknown>;
  if (target.transport === "claude-cli") {
    normalized.executable = resolve(target.executable);
    if (target.cwd) normalized.cwd = resolve(target.cwd);
  }
  if (target.transport === "antigravity-desktop") {
    normalized.allowedConversationIds = [
      ...new Set(target.allowedConversationIds.map((id) => id.trim().toLowerCase())),
    ].sort();
    if (target.antigravityDir) normalized.antigravityDir = resolve(target.antigravityDir);
    if (target.sidecarDataDir) normalized.sidecarDataDir = resolve(target.sidecarDataDir);
    if (target.allowedWorkspaces) {
      normalized.allowedWorkspaces = target.allowedWorkspaces.map((ws) => resolve(ws)).sort();
    }
  }
  if (target.transport === "codex" || target.transport === "acp" || target.transport === "acpx") {
    normalized.cwd = resolve(target.cwd ?? process.cwd());
  } else if (typeof normalized.cwd === "string") {
    normalized.cwd = resolve(normalized.cwd);
  }
  if (target.transport === "acpx" && target.acpxRuntimePath) {
    normalized.acpxRuntimePath = resolve(target.acpxRuntimePath);
  }
  if (target.transport === "a2a") {
    normalized.url = normalizeA2ABaseUrl(target.url);
  }
  if (target.transport === "browser") {
    normalized.sessionUrl =
      parseBrowserSessionRoute(target.sessionUrl, target.basePath, target.agentId)?.identity ??
      target.sessionUrl;
  }
  return createHash("sha256").update(JSON.stringify(canonical(normalized))).digest("hex");
}

export function contractFingerprint(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(canonical(value))).digest("hex");
}
