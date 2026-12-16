import { randomUUID } from "node:crypto";
import { normalizeA2ABaseUrl } from "./config.js";
import {
  BridgeError,
  type A2AExtensionDeclaration,
  type A2AObservedExtensionResult,
  type A2ATargetConfig,
  type A2AVerifiedArtifactRecord,
} from "./types.js";

/** Domain-agnostic optional A2A extension URI for structured verified handoff artifacts. */
export const CLAWHANDOFF_VERIFIED_HANDOFF_EXTENSION_URI = "urn:clawhandoff:verified-handoff:v1";

/** Hard memory/resource bounds (CWE-400) applied to all A2A JSON, SSE, and artifact peer responses. */
const MAX_A2A_AGENT_CARD_BYTES = 512 * 1024;
const MAX_A2A_JSON_BYTES = 4 * 1024 * 1024;
const MAX_A2A_SSE_FRAME_BYTES = 1 * 1024 * 1024;
const MAX_A2A_SSE_TOTAL_BYTES = 16 * 1024 * 1024;
const MAX_A2A_ARTIFACTS = 64;
const MAX_A2A_ARTIFACT_TEXT_CHARS = 2 * 1024 * 1024;
const MAX_A2A_TOTAL_ARTIFACT_TEXT_CHARS = 4 * 1024 * 1024;
const MAX_A2A_VERIFIED_ARTIFACTS = 64;

async function readBoundedJson(response: Response, maxBytes: number, label: string): Promise<unknown> {
  if (!response.body) {
    const raw = await response.text();
    if (Buffer.byteLength(raw, "utf8") > maxBytes) {
      throw new BridgeError(
        "CONTRACT_VIOLATION",
        `${label} exceeded maximum allowed response size (${maxBytes} bytes).`,
      );
    }
    return JSON.parse(raw) as unknown;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          try {
            await reader.cancel();
          } catch {
            // ignore cancel error
          }
          throw new BridgeError(
            "CONTRACT_VIOLATION",
            `${label} exceeded maximum allowed response size (${maxBytes} bytes).`,
          );
        }
        chunks.push(value);
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore lock release error
    }
  }
  const merged = Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)));
  return JSON.parse(merged.toString("utf8")) as unknown;
}

export interface ResolvedAgentCard {
  name: string;
  version?: string;
  protocolVersion: "1.0" | "0.3";
  rpcUrl: string;
  streaming?: boolean;
  extensions?: A2AExtensionDeclaration[];
  negotiatedExtensions?: string[];
}

export type A2AObservedTaskState =
  | "running"
  | "completed"
  | "input_required"
  | "failed"
  | "auth_required"
  | "canceled";

export type A2ATurnObservation =
  | {
      kind: "message";
      messageId: string;
      contextId?: string;
      replyText: string;
      a2aObserved?: A2AObservedExtensionResult;
    }
  | {
      kind: "task";
      taskId: string;
      contextId?: string;
      state: A2AObservedTaskState;
      replyText?: string;
      errorMessage?: string;
      verifiedArtifacts?: A2AVerifiedArtifactRecord[];
      a2aObserved?: A2AObservedExtensionResult;
    };

export type A2AStreamAttemptResult =
  | A2ATurnObservation
  | { kind: "unsupported" }
  | { kind: "not_found" };

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function readString(record: Record<string, unknown> | null, key: string): string | undefined {
  const value = record?.[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function extractPartsText(partsValue: unknown): string {
  if (!Array.isArray(partsValue)) return "";
  const chunks: string[] = [];
  for (const rawPart of partsValue) {
    const part = asRecord(rawPart);
    if (!part) continue;
    if (typeof part.text === "string" && part.text.length > 0) {
      chunks.push(part.text);
    } else if (part.data !== undefined && typeof part.data === "object" && part.data !== null) {
      chunks.push(JSON.stringify(part.data));
    }
  }
  return chunks.join("\n").trim();
}

function extractMessageText(messageValue: unknown): string {
  const message = asRecord(messageValue);
  if (!message) return "";
  return extractPartsText(message.parts ?? message.content);
}

function isAgentRole(roleValue: unknown): boolean {
  if (typeof roleValue !== "string") return false;
  const upper = roleValue.toUpperCase();
  return upper === "AGENT" || upper === "ROLE_AGENT" || upper === "ASSISTANT";
}

function isUserRole(roleValue: unknown): boolean {
  if (typeof roleValue !== "string") return false;
  const upper = roleValue.toUpperCase();
  return upper === "USER" || upper === "ROLE_USER";
}

function extractTaskReplyText(task: Record<string, unknown>): string {
  const candidates: string[] = [];

  if (Array.isArray(task.artifacts)) {
    const artifactTexts: string[] = [];
    for (const rawArtifact of task.artifacts) {
      const artifact = asRecord(rawArtifact);
      if (!artifact) continue;
      const text = extractPartsText(artifact.parts ?? artifact.content);
      if (text) artifactTexts.push(text);
    }
    if (artifactTexts.length > 0) {
      candidates.push(artifactTexts.join("\n\n"));
    }
  }

  const status = asRecord(task.status);
  const statusText = extractMessageText(status?.message);
  if (statusText) {
    candidates.push(statusText);
  }

  if (Array.isArray(task.history)) {
    for (let i = task.history.length - 1; i >= 0; i -= 1) {
      const entry = asRecord(task.history[i]);
      if (entry && isAgentRole(entry.role)) {
        const text = extractMessageText(entry);
        if (text) {
          candidates.push(text);
          break;
        }
      }
    }
  }

  const withFence = candidates.find((text) => /```handoff-result\s*[\s\S]*?```/i.test(text));
  if (withFence) return withFence;
  return candidates.join("\n\n").trim();
}

function normalizeTaskState(rawState: unknown): A2AObservedTaskState {
  const cleaned = typeof rawState === "string"
    ? rawState.trim().replace(/^TASK_STATE_/i, "").toLowerCase().replace(/_/g, "-")
    : "";
  switch (cleaned) {
    case "submitted":
    case "working":
    case "unspecified":
    case "":
      return "running";
    case "completed":
      return "completed";
    case "input-required":
      return "input_required";
    case "auth-required":
      return "auth_required";
    case "canceled":
    case "cancelled":
      return "canceled";
    case "failed":
    case "rejected":
    default:
      return "failed";
  }
}

const SHA256_RE = /^[a-f0-9]{64}$/i;

function parseVerifiedArtifactItem(raw: unknown): A2AVerifiedArtifactRecord | undefined {
  const rec = asRecord(raw);
  if (!rec) return undefined;
  const shaRaw = readString(rec, "sha256") ?? readString(rec, "digest");
  const sha256 = shaRaw && SHA256_RE.test(shaRaw) ? shaRaw.toLowerCase() : undefined;
  const name = readString(rec, "name") ?? readString(rec, "artifactId") ?? readString(rec, "id");
  const uri = readString(rec, "uri") ?? readString(rec, "path");
  const mimeType = readString(rec, "mimeType") ?? readString(rec, "mediaType");
  const status = readString(rec, "status") ?? readString(rec, "verificationStatus");
  const metadata = asRecord(rec.metadata) ?? undefined;
  if (!name && !sha256 && !uri && !status) return undefined;
  return {
    ...(name ? { name } : {}),
    ...(sha256 ? { sha256 } : {}),
    ...(uri ? { uri } : {}),
    ...(mimeType ? { mimeType } : {}),
    ...(status ? { status } : {}),
    ...(metadata ? { metadata } : {}),
  };
}

function extractVerifiedArtifactsFromList(rawArtifacts: unknown): A2AVerifiedArtifactRecord[] {
  if (!Array.isArray(rawArtifacts)) return [];
  if (rawArtifacts.length > MAX_A2A_ARTIFACTS) {
    throw new BridgeError(
      "CONTRACT_VIOLATION",
      `A2A response exceeded maximum retained artifacts (${MAX_A2A_ARTIFACTS}).`,
    );
  }
  const out: A2AVerifiedArtifactRecord[] = [];
  const pushBounded = (parsed: A2AVerifiedArtifactRecord | undefined) => {
    if (!parsed) return;
    if (out.length >= MAX_A2A_VERIFIED_ARTIFACTS) {
      throw new BridgeError(
        "CONTRACT_VIOLATION",
        `A2A response exceeded maximum verified artifact metadata records (${MAX_A2A_VERIFIED_ARTIFACTS}).`,
      );
    }
    out.push(parsed);
  };
  for (const rawArtifact of rawArtifacts) {
    const artifact = asRecord(rawArtifact);
    if (!artifact) continue;
    const meta = asRecord(artifact.metadata);
    const extMeta = asRecord(meta?.[CLAWHANDOFF_VERIFIED_HANDOFF_EXTENSION_URI]);
    if (extMeta) {
      if (Array.isArray(extMeta.artifacts)) {
        for (const entry of extMeta.artifacts) {
          pushBounded(parseVerifiedArtifactItem(entry));
        }
      } else {
        pushBounded(
          parseVerifiedArtifactItem({
            name: readString(artifact, "name") ?? readString(artifact, "artifactId"),
            ...extMeta,
          }),
        );
      }
    }
    const parts = Array.isArray(artifact.parts) ? artifact.parts : Array.isArray(artifact.content) ? artifact.content : [];
    for (const rawPart of parts) {
      const part = asRecord(rawPart);
      const data = asRecord(part?.data);
      if (!data) continue;
      if (Array.isArray(data.artifacts)) {
        for (const entry of data.artifacts) {
          pushBounded(parseVerifiedArtifactItem(entry));
        }
      } else if (
        readString(data, "sha256") ||
        readString(data, "verificationStatus") ||
        readString(data, "extensionUri") === CLAWHANDOFF_VERIFIED_HANDOFF_EXTENSION_URI
      ) {
        pushBounded(
          parseVerifiedArtifactItem({
            name: readString(artifact, "name") ?? readString(artifact, "artifactId"),
            ...data,
          }),
        );
      }
    }
  }
  return out;
}

function parseTaskObservation(task: Record<string, unknown>): A2ATurnObservation {
  const taskId = readString(task, "id");
  if (!taskId) {
    throw new BridgeError("TARGET_UNAVAILABLE", "A2A server returned a Task payload without a task id.");
  }
  const contextId = readString(task, "contextId") ?? readString(task, "context_id");
  const status = asRecord(task.status);
  const state = normalizeTaskState(status?.state);
  const replyText = extractTaskReplyText(task) || undefined;
  const statusMsg = extractMessageText(status?.message);
  const verifiedArtifacts = extractVerifiedArtifactsFromList(task.artifacts);
  return {
    kind: "task",
    taskId,
    contextId,
    state,
    replyText,
    ...(verifiedArtifacts.length > 0 ? { verifiedArtifacts } : {}),
    errorMessage:
      state === "failed" || state === "auth_required"
        ? statusMsg || `Remote A2A task ended in state "${String(status?.state ?? state)}".`
        : undefined,
  };
}

function parseSendResult(result: unknown): A2ATurnObservation {
  const record = asRecord(result);
  if (!record) {
    throw new BridgeError("TARGET_UNAVAILABLE", "A2A server returned a non-object JSON-RPC result.");
  }
  // A2A v1.0 SendMessageResponse wraps `{ task }` or `{ message }`.
  const wrappedTask = asRecord(record.task);
  if (wrappedTask) return parseTaskObservation(wrappedTask);
  const wrappedMessage = asRecord(record.message);
  if (wrappedMessage) {
    return {
      kind: "message",
      messageId: readString(wrappedMessage, "messageId") ?? readString(wrappedMessage, "message_id") ?? randomUUID(),
      contextId: readString(wrappedMessage, "contextId") ?? readString(wrappedMessage, "context_id"),
      replyText: extractMessageText(wrappedMessage),
    };
  }
  // A2A v0.3 returns Task (`kind: "task"` or `status` + `id`) or Message (`kind: "message"` or `parts`) directly.
  if (record.kind === "message" || (Array.isArray(record.parts) && !record.status)) {
    return {
      kind: "message",
      messageId: readString(record, "messageId") ?? readString(record, "message_id") ?? randomUUID(),
      contextId: readString(record, "contextId") ?? readString(record, "context_id"),
      replyText: extractMessageText(record),
    };
  }
  return parseTaskObservation(record);
}

export class A2AClient {
  private readonly target: A2ATargetConfig;
  private readonly baseUrl: string;
  private readonly approvedUrl: URL;
  private readonly timeoutMs: number;
  private cachedCard?: ResolvedAgentCard;

  constructor(target: A2ATargetConfig) {
    this.target = target;
    this.baseUrl = normalizeA2ABaseUrl(target.url);
    this.approvedUrl = new URL(this.baseUrl);
    this.timeoutMs = target.rpcTimeoutMs ?? 30_000;
  }

  /**
   * Bind every discovered Agent Card or RPC URL strictly to the operator-configured target origin.
   * Blocks cross-origin SSRF, HTTPS-to-HTTP downgrade, unsupported schemes, inline credentials, and fragments.
   */
  private resolveApprovedEndpointUrl(rawUrl: string, source: string): URL {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl, `${this.baseUrl}/`);
    } catch {
      throw new BridgeError("CONTRACT_VIOLATION", `A2A ${source} URL "${rawUrl}" is not a valid URL.`);
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      throw new BridgeError(
        "CONTRACT_VIOLATION",
        `Refusing A2A ${source} URL with unsupported scheme "${parsed.protocol}".`,
      );
    }
    if (parsed.username || parsed.password) {
      throw new BridgeError(
        "CONTRACT_VIOLATION",
        `Refusing A2A ${source} URL containing embedded credentials.`,
      );
    }
    if (parsed.hash) {
      throw new BridgeError(
        "CONTRACT_VIOLATION",
        `Refusing A2A ${source} URL containing a fragment.`,
      );
    }
    if (this.approvedUrl.protocol === "https:" && parsed.protocol !== "https:") {
      throw new BridgeError(
        "CONTRACT_VIOLATION",
        `Refusing A2A ${source} URL "${parsed.origin}": HTTPS-to-HTTP downgrade from configured target "${this.approvedUrl.origin}" is blocked.`,
      );
    }
    if (parsed.origin !== this.approvedUrl.origin) {
      throw new BridgeError(
        "CONTRACT_VIOLATION",
        `Refusing cross-origin A2A ${source} URL "${parsed.origin}": discovered endpoints must match configured target origin "${this.approvedUrl.origin}".`,
      );
    }
    return parsed;
  }

  private buildHeaders(
    endpointUrl: URL,
    protocolVersion?: "1.0" | "0.3",
    includeJsonContentType = false,
    options?: { accept?: string; requestedExtensions?: string[] },
  ): Record<string, string> {
    if (endpointUrl.origin !== this.approvedUrl.origin || endpointUrl.protocol !== this.approvedUrl.protocol) {
      throw new BridgeError(
        "CONTRACT_VIOLATION",
        `Refusing to send A2A credentials to unapproved origin "${endpointUrl.origin}".`,
      );
    }
    const headers: Record<string, string> = {
      Accept: options?.accept ?? "application/json",
      ...(this.target.headers ?? {}),
    };
    if (includeJsonContentType) {
      headers["Content-Type"] = "application/json";
    }
    if (protocolVersion === "1.0") {
      headers["A2A-Version"] = "1.0";
    }
    if (options?.requestedExtensions && options.requestedExtensions.length > 0) {
      const extHeader = protocolVersion === "0.3" ? "X-A2A-Extensions" : "A2A-Extensions";
      headers[extHeader] = options.requestedExtensions.join(", ");
    }
    if (this.target.authTokenEnvVar) {
      const token = process.env[this.target.authTokenEnvVar]?.trim();
      if (!token) {
        throw new BridgeError(
          "AUTH_LOGIN_REQUIRED",
          `Environment variable "${this.target.authTokenEnvVar}" is not set for A2A target "${this.target.targetId}".`,
          `Export ${this.target.authTokenEnvVar} before running handoffs to "${this.target.targetId}".`,
        );
      }
      if (this.target.authHeaderName) {
        headers[this.target.authHeaderName] = token;
      } else {
        headers.Authorization = /^bearer\s+/i.test(token) ? token : `Bearer ${token}`;
      }
    }
    return headers;
  }

  private async fetchApproved(
    rawUrl: string,
    source: string,
    init: {
      method: "GET" | "POST";
      protocolVersion?: "1.0" | "0.3";
      body?: string;
      accept?: string;
      requestedExtensions?: string[];
      signal?: AbortSignal;
      timeoutMs?: number;
    },
  ): Promise<{ url: string; response: Response }> {
    const approvedEndpoint = this.resolveApprovedEndpointUrl(rawUrl, source);
    const headers = this.buildHeaders(approvedEndpoint, init.protocolVersion, init.body !== undefined, {
      accept: init.accept,
      requestedExtensions: init.requestedExtensions,
    });
    const url = approvedEndpoint.toString();
    const timeoutSignal = AbortSignal.timeout(init.timeoutMs ?? this.timeoutMs);
    const signal = init.signal ? AbortSignal.any([init.signal, timeoutSignal]) : timeoutSignal;
    const response = await fetch(url, {
      method: init.method,
      headers,
      ...(init.body !== undefined ? { body: init.body } : {}),
      redirect: "manual",
      signal,
    });
    if (response.status >= 300 && response.status < 400) {
      throw new BridgeError(
        "CONTRACT_VIOLATION",
        `A2A ${source} "${url}" returned HTTP ${response.status} redirect; automatic redirects are disabled to prevent credential disclosure.`,
      );
    }
    return { url, response };
  }

  private parseCardExtensions(capabilities: Record<string, unknown> | null): A2AExtensionDeclaration[] {
    if (!Array.isArray(capabilities?.extensions)) return [];
    const parsed: A2AExtensionDeclaration[] = [];
    for (const rawExt of capabilities.extensions) {
      const ext = asRecord(rawExt);
      const uri = readString(ext, "uri");
      if (!uri) continue;
      const description = readString(ext, "description");
      const required = typeof ext?.required === "boolean" ? ext.required : undefined;
      const params = asRecord(ext?.params) ?? undefined;
      parsed.push({
        uri,
        ...(description ? { description } : {}),
        ...(required !== undefined ? { required } : {}),
        ...(params ? { params } : {}),
      });
    }
    return parsed;
  }

  private computeRequestedExtensions(card: ResolvedAgentCard): string[] {
    const requested: string[] = [];
    const addUnique = (uri: string) => {
      const trimmed = uri.trim();
      if (trimmed && !requested.includes(trimmed)) requested.push(trimmed);
    };
    for (const uri of this.target.requiredExtensions ?? []) addUnique(uri);
    for (const uri of this.target.requestedExtensions ?? []) addUnique(uri);
    if (card.extensions?.some((ext) => ext.uri === CLAWHANDOFF_VERIFIED_HANDOFF_EXTENSION_URI)) {
      addUnique(CLAWHANDOFF_VERIFIED_HANDOFF_EXTENSION_URI);
    }
    return requested;
  }

  private assertCardExtensionCompatibility(extensions: A2AExtensionDeclaration[]): string[] {
    const declaredSupported = new Set<string>([
      CLAWHANDOFF_VERIFIED_HANDOFF_EXTENSION_URI,
      ...(this.target.requestedExtensions ?? []),
      ...(this.target.requiredExtensions ?? []),
    ]);
    const unsupportedRequired = extensions
      .filter((ext) => ext.required === true && !declaredSupported.has(ext.uri))
      .map((ext) => ext.uri);
    if (unsupportedRequired.length > 0) {
      throw new BridgeError(
        "CONTRACT_VIOLATION",
        `A2A target "${this.target.targetId}" requires extension(s) not declared in target config: ${unsupportedRequired.join(", ")}.`,
        `Add supported URI(s) to requestedExtensions/requiredExtensions on target "${this.target.targetId}" only if this workflow honors their contract.`,
      );
    }
    const cardUris = new Set(extensions.map((ext) => ext.uri));
    const missingClientRequired = (this.target.requiredExtensions ?? []).filter((uri) => !cardUris.has(uri));
    if (missingClientRequired.length > 0) {
      throw new BridgeError(
        "CONTRACT_VIOLATION",
        `A2A target "${this.target.targetId}" Agent Card does not advertise required extension(s): ${missingClientRequired.join(", ")}.`,
      );
    }
    const negotiated: string[] = [];
    for (const uri of [
      ...(this.target.requiredExtensions ?? []),
      ...(this.target.requestedExtensions ?? []),
      CLAWHANDOFF_VERIFIED_HANDOFF_EXTENSION_URI,
    ]) {
      if (cardUris.has(uri) && !negotiated.includes(uri)) {
        negotiated.push(uri);
      }
    }
    return negotiated;
  }

  private extractActivatedExtensions(response: Response, requested: string[]): string[] {
    const raw =
      response.headers.get("a2a-extensions") ??
      response.headers.get("x-a2a-extensions") ??
      "";
    const activated = raw
      .split(",")
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
    const uniqueActivated = [...new Set(activated)];
    const required = this.target.requiredExtensions ?? [];
    const missingRequired = required.filter((uri) => !uniqueActivated.includes(uri));
    if (missingRequired.length > 0) {
      throw new BridgeError(
        "CONTRACT_VIOLATION",
        `A2A server for "${this.target.targetId}" did not activate required extension(s): ${missingRequired.join(", ")} (requested: ${requested.join(", ") || "none"}, activated: ${uniqueActivated.join(", ") || "none"}).`,
      );
    }
    return uniqueActivated;
  }

  private buildA2AObserved(
    card: ResolvedAgentCard,
    transportMode: "sse" | "poll",
    requestedExtensions: string[],
    activatedExtensions: string[],
    verifiedArtifacts?: A2AVerifiedArtifactRecord[],
  ): A2AObservedExtensionResult {
    const verifiedHandoffExtensionActive = activatedExtensions.includes(
      CLAWHANDOFF_VERIFIED_HANDOFF_EXTENSION_URI,
    );
    return {
      protocolVersion: card.protocolVersion,
      transportMode,
      requestedExtensions,
      activatedExtensions,
      verifiedHandoffExtensionActive,
      ...(verifiedArtifacts && verifiedArtifacts.length > 0 ? { verifiedArtifacts } : {}),
    };
  }

  async discoverAgentCard(forceRefresh = false): Promise<ResolvedAgentCard> {
    if (this.cachedCard && !forceRefresh) {
      return this.cachedCard;
    }

    const basePrefix = this.approvedUrl.pathname === "/" ? "" : this.approvedUrl.pathname;
    const candidatePaths = this.target.agentCardPath
      ? [this.target.agentCardPath]
      : [
          `${basePrefix}/.well-known/agent-card.json`,
          `${basePrefix}/.well-known/agent.json`,
          ...(basePrefix ? ["/.well-known/agent-card.json", "/.well-known/agent.json"] : []),
        ];

    let lastStatus: number | undefined;
    let lastError: string | undefined;

    for (const relPath of candidatePaths) {
      const normalizedPath = relPath.startsWith("/") ? relPath : `/${relPath}`;
      let cardUrl: string;
      let response: Response;
      try {
        ({ url: cardUrl, response } = await this.fetchApproved(normalizedPath, "Agent Card", { method: "GET" }));
      } catch (err) {
        if (err instanceof BridgeError) throw err;
        lastError = err instanceof Error ? err.message : String(err);
        continue;
      }

      if (response.status === 401 || response.status === 403) {
        throw new BridgeError(
          "AUTH_LOGIN_REQUIRED",
          `A2A Agent Card endpoint "${cardUrl}" rejected authentication (HTTP ${response.status}).`,
          this.target.authTokenEnvVar
            ? `Verify credentials in ${this.target.authTokenEnvVar}.`
            : "Configure authTokenEnvVar on this A2A target.",
        );
      }

      if (response.status === 404) {
        lastStatus = 404;
        continue;
      }

      if (!response.ok) {
        lastStatus = response.status;
        lastError = `HTTP ${response.status}`;
        continue;
      }

      let rawCard: unknown;
      try {
        rawCard = await readBoundedJson(response, MAX_A2A_AGENT_CARD_BYTES, `A2A Agent Card at "${cardUrl}"`);
      } catch (err) {
        if (err instanceof BridgeError) throw err;
        throw new BridgeError(
          "TARGET_UNAVAILABLE",
          `A2A Agent Card at "${cardUrl}" returned invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      const card = this.resolveCardObject(rawCard);
      this.cachedCard = card;
      return card;
    }

    throw new BridgeError(
      "TARGET_UNAVAILABLE",
      `Unable to resolve A2A Agent Card from "${this.baseUrl}" (${lastError ?? (lastStatus ? `HTTP ${lastStatus}` : "unreachable")}).`,
    );
  }

  private resolveCardObject(raw: unknown): ResolvedAgentCard {
    const card = asRecord(raw);
    if (!card) {
      throw new BridgeError("TARGET_UNAVAILABLE", "A2A Agent Card payload is not a JSON object.");
    }
    const name = readString(card, "name") ?? this.target.targetId;
    const version = readString(card, "version");
    const capabilities = asRecord(card.capabilities);
    const streaming = typeof capabilities?.streaming === "boolean" ? capabilities.streaming : undefined;
    const extensions = this.parseCardExtensions(capabilities);
    const negotiatedExtensions = this.assertCardExtensionCompatibility(extensions);
    const configuredVersion = this.target.protocolVersion ?? "auto";

    // A2A v1.0 supportedInterfaces array
    if (Array.isArray(card.supportedInterfaces)) {
      const jsonRpcIface = card.supportedInterfaces
        .map(asRecord)
        .find((iface) => {
          const binding = (readString(iface, "protocolBinding") ?? readString(iface, "transport") ?? "").toUpperCase();
          return !binding || binding === "JSONRPC" || binding === "JSON-RPC";
        });
      if (jsonRpcIface) {
        const ifaceUrl = readString(jsonRpcIface, "url") ?? this.baseUrl;
        const ifaceProto = readString(jsonRpcIface, "protocolVersion") ?? readString(card, "protocolVersion") ?? "1.0";
        const resolvedProto: "1.0" | "0.3" =
          configuredVersion !== "auto"
            ? configuredVersion
            : ifaceProto.startsWith("0.")
              ? "0.3"
              : "1.0";
        return {
          name,
          version,
          protocolVersion: resolvedProto,
          rpcUrl: this.resolveApprovedEndpointUrl(ifaceUrl, "RPC endpoint").toString(),
          streaming,
          ...(extensions.length > 0 ? { extensions } : {}),
          ...(negotiatedExtensions.length > 0 ? { negotiatedExtensions } : {}),
        };
      }
    }

    // A2A v0.3 url + preferredTransport / additionalInterfaces
    let rpcUrl = readString(card, "url") ?? this.baseUrl;
    const preferredTransport = (readString(card, "preferredTransport") ?? "JSONRPC").toUpperCase();
    if (preferredTransport !== "JSONRPC" && preferredTransport !== "JSON-RPC" && Array.isArray(card.additionalInterfaces)) {
      const altJsonRpc = card.additionalInterfaces
        .map(asRecord)
        .find((iface) => {
          const transport = (readString(iface, "transport") ?? "").toUpperCase();
          return transport === "JSONRPC" || transport === "JSON-RPC";
        });
      const altUrl = readString(altJsonRpc ?? null, "url");
      if (altUrl) rpcUrl = altUrl;
    }

    const declaredProto = readString(card, "protocolVersion") ?? "0.3.0";
    const resolvedProto: "1.0" | "0.3" =
      configuredVersion !== "auto"
        ? configuredVersion
        : declaredProto.startsWith("1.")
          ? "1.0"
          : "0.3";

    return {
      name,
      version,
      protocolVersion: resolvedProto,
      rpcUrl: this.resolveApprovedEndpointUrl(rpcUrl, "RPC endpoint").toString(),
      streaming,
      ...(extensions.length > 0 ? { extensions } : {}),
      ...(negotiatedExtensions.length > 0 ? { negotiatedExtensions } : {}),
    };
  }

  private async rpcCall(
    card: ResolvedAgentCard,
    method: string,
    params: Record<string, unknown>,
  ): Promise<{
    result?: unknown;
    error?: { code?: number; message: string };
    requestedExtensions: string[];
    activatedExtensions: string[];
  }> {
    const requestedExtensions = this.computeRequestedExtensions(card);
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: randomUUID(),
      method,
      params,
    });
    let response: Response;
    try {
      ({ response } = await this.fetchApproved(card.rpcUrl, "RPC endpoint", {
        method: "POST",
        protocolVersion: card.protocolVersion,
        body,
        requestedExtensions,
      }));
    } catch (err) {
      if (err instanceof BridgeError) throw err;
      throw new BridgeError(
        "TARGET_UNAVAILABLE",
        `A2A JSON-RPC call "${method}" to "${card.rpcUrl}" failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    if (response.status === 401 || response.status === 403) {
      throw new BridgeError(
        "AUTH_LOGIN_REQUIRED",
        `A2A endpoint "${card.rpcUrl}" rejected authentication on "${method}" (HTTP ${response.status}).`,
      );
    }

    let parsed: unknown;
    try {
      parsed = await readBoundedJson(response, MAX_A2A_JSON_BYTES, `A2A JSON-RPC "${method}" response from "${card.rpcUrl}"`);
    } catch (err) {
      if (err instanceof BridgeError) throw err;
      throw new BridgeError(
        "TARGET_UNAVAILABLE",
        `A2A endpoint "${card.rpcUrl}" returned non-JSON HTTP ${response.status} on "${method}".`,
      );
    }

    const envelope = asRecord(parsed);
    const errObj = asRecord(envelope?.error);
    if (errObj) {
      return {
        error: {
          code: typeof errObj.code === "number" ? errObj.code : undefined,
          message: readString(errObj, "message") ?? JSON.stringify(errObj),
        },
        requestedExtensions,
        activatedExtensions: [],
      };
    }

    if (!response.ok) {
      throw new BridgeError(
        "TARGET_UNAVAILABLE",
        `A2A endpoint "${card.rpcUrl}" failed with HTTP ${response.status} on "${method}".`,
      );
    }

    const activatedExtensions = this.extractActivatedExtensions(response, requestedExtensions);
    return { result: envelope?.result, requestedExtensions, activatedExtensions };
  }

  private buildSendRpcParams(
    card: ResolvedAgentCard,
    params: { messageId: string; promptText: string; contextId?: string; handoffId: string },
    streaming: boolean,
  ): Record<string, unknown> {
    const isV1 = card.protocolVersion === "1.0";
    if (isV1) {
      return {
        message: {
          messageId: params.messageId,
          role: "ROLE_USER",
          parts: [{ text: params.promptText }],
          ...(params.contextId ? { contextId: params.contextId } : {}),
        },
        ...(streaming ? {} : { configuration: { returnImmediately: true } }),
        metadata: {
          handoffId: params.handoffId,
        },
      };
    }
    return {
      message: {
        kind: "message",
        messageId: params.messageId,
        role: "user",
        parts: [{ kind: "text", text: params.promptText }],
        ...(params.contextId ? { contextId: params.contextId } : {}),
      },
      ...(streaming ? {} : { configuration: { blocking: false } }),
      metadata: {
        handoffId: params.handoffId,
      },
    };
  }

  private async consumeSseStream(
    card: ResolvedAgentCard,
    method: string,
    rpcParams: Record<string, unknown>,
    options: { waitBudgetMs: number; knownTaskId?: string; knownContextId?: string },
  ): Promise<A2AStreamAttemptResult> {
    const requestedExtensions = this.computeRequestedExtensions(card);
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: randomUUID(),
      method,
      params: rpcParams,
    });
    const controller = new AbortController();
    const budgetMs = Math.max(50, options.waitBudgetMs);
    const budgetTimer = setTimeout(() => controller.abort(), budgetMs);
    let response: Response;
    try {
      ({ response } = await this.fetchApproved(card.rpcUrl, "SSE endpoint", {
        method: "POST",
        protocolVersion: card.protocolVersion,
        body,
        accept: "text/event-stream, application/json",
        requestedExtensions,
        signal: controller.signal,
        timeoutMs: Math.max(this.timeoutMs, budgetMs + 5_000),
      }));
    } catch (err) {
      clearTimeout(budgetTimer);
      if (err instanceof BridgeError) throw err;
      if (controller.signal.aborted && options.knownTaskId) {
        return {
          kind: "task",
          taskId: options.knownTaskId,
          contextId: options.knownContextId,
          state: "running",
        };
      }
      throw new BridgeError(
        "TARGET_UNAVAILABLE",
        `A2A SSE call "${method}" to "${card.rpcUrl}" failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    if (response.status === 401 || response.status === 403) {
      clearTimeout(budgetTimer);
      throw new BridgeError(
        "AUTH_LOGIN_REQUIRED",
        `A2A endpoint "${card.rpcUrl}" rejected authentication on "${method}" (HTTP ${response.status}).`,
      );
    }

    if (response.status === 405 || response.status === 406 || response.status === 501) {
      clearTimeout(budgetTimer);
      return { kind: "unsupported" };
    }

    const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
    if (!contentType.includes("text/event-stream")) {
      clearTimeout(budgetTimer);
      let parsed: unknown;
      try {
        parsed = await readBoundedJson(response, MAX_A2A_JSON_BYTES, `A2A "${method}" response from "${card.rpcUrl}"`);
      } catch (err) {
        if (err instanceof BridgeError) throw err;
        if (!response.ok) {
          throw new BridgeError(
            "TARGET_UNAVAILABLE",
            `A2A endpoint "${card.rpcUrl}" failed with HTTP ${response.status} on "${method}".`,
          );
        }
        return { kind: "unsupported" };
      }
      const env = asRecord(parsed);
      const errObj = asRecord(env?.error);
      if (errObj) {
        const code = typeof errObj.code === "number" ? errObj.code : undefined;
        const msg = readString(errObj, "message") ?? JSON.stringify(errObj);
        if (code === -32601 || /method\s+not\s+found|unsupported/i.test(msg)) {
          return { kind: "unsupported" };
        }
        if (code === -32001 || /not\s*found/i.test(msg)) {
          return { kind: "not_found" };
        }
        throw new BridgeError("TARGET_UNAVAILABLE", `A2A ${method} failed (${code ?? "error"}): ${msg}`);
      }
      if (!response.ok) {
        throw new BridgeError(
          "TARGET_UNAVAILABLE",
          `A2A endpoint "${card.rpcUrl}" failed with HTTP ${response.status} on "${method}".`,
        );
      }
      const activatedExtensions = this.extractActivatedExtensions(response, requestedExtensions);
      const obs = parseSendResult(env?.result);
      obs.a2aObserved = this.buildA2AObserved(
        card,
        "poll",
        requestedExtensions,
        activatedExtensions,
        obs.kind === "task" ? obs.verifiedArtifacts : undefined,
      );
      return obs;
    }

    if (!response.ok || !response.body) {
      clearTimeout(budgetTimer);
      throw new BridgeError(
        "TARGET_UNAVAILABLE",
        `A2A SSE endpoint "${card.rpcUrl}" failed with HTTP ${response.status} on "${method}".`,
      );
    }

    const activatedExtensions = this.extractActivatedExtensions(response, requestedExtensions);
    let taskId = options.knownTaskId;
    let contextId = options.knownContextId;
    let state: A2AObservedTaskState = "running";
    let statusMessageText: string | undefined;
    let errorMessage: string | undefined;
    let immediateMessage: A2ATurnObservation | undefined;
    const artifactOrder: string[] = [];
    const artifactChunks = new Map<string, string>();
    const verifiedArtifacts: A2AVerifiedArtifactRecord[] = [];

    let totalArtifactChars = 0;

    const recordArtifact = (artifact: Record<string, unknown>, append?: boolean) => {
      const artId = readString(artifact, "artifactId") ?? readString(artifact, "name") ?? `art_${artifactOrder.length}`;
      const text = extractPartsText(artifact.parts ?? artifact.content);
      if (text) {
        if (!artifactChunks.has(artId)) {
          if (artifactOrder.length >= MAX_A2A_ARTIFACTS) {
            throw new BridgeError(
              "CONTRACT_VIOLATION",
              `A2A SSE stream exceeded maximum retained artifacts (${MAX_A2A_ARTIFACTS}).`,
            );
          }
          if (
            text.length > MAX_A2A_ARTIFACT_TEXT_CHARS ||
            totalArtifactChars + text.length > MAX_A2A_TOTAL_ARTIFACT_TEXT_CHARS
          ) {
            throw new BridgeError(
              "CONTRACT_VIOLATION",
              `A2A SSE stream exceeded maximum retained artifact text size (${MAX_A2A_TOTAL_ARTIFACT_TEXT_CHARS} chars).`,
            );
          }
          artifactOrder.push(artId);
          artifactChunks.set(artId, text);
          totalArtifactChars += text.length;
        } else {
          const prev = artifactChunks.get(artId) ?? "";
          const next = append ? `${prev}${text}` : text;
          const nextTotal = totalArtifactChars - prev.length + next.length;
          if (
            next.length > MAX_A2A_ARTIFACT_TEXT_CHARS ||
            nextTotal > MAX_A2A_TOTAL_ARTIFACT_TEXT_CHARS
          ) {
            throw new BridgeError(
              "CONTRACT_VIOLATION",
              `A2A SSE stream exceeded maximum retained artifact text size (${MAX_A2A_TOTAL_ARTIFACT_TEXT_CHARS} chars).`,
            );
          }
          artifactChunks.set(artId, next);
          totalArtifactChars = nextTotal;
        }
      }
      for (const va of extractVerifiedArtifactsFromList([artifact])) {
        if (verifiedArtifacts.length >= MAX_A2A_VERIFIED_ARTIFACTS) {
          throw new BridgeError(
            "CONTRACT_VIOLATION",
            `A2A SSE stream exceeded maximum verified artifact metadata records (${MAX_A2A_VERIFIED_ARTIFACTS}).`,
          );
        }
        verifiedArtifacts.push(va);
      }
    };

    const handleFramePayload = (rawData: string): boolean => {
      const trimmed = rawData.trim();
      if (!trimmed || trimmed === "[DONE]") return false;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        return false;
      }
      const envelope = asRecord(parsed);
      const errObj = asRecord(envelope?.error);
      if (errObj) {
        const code = typeof errObj.code === "number" ? errObj.code : undefined;
        const msg = readString(errObj, "message") ?? JSON.stringify(errObj);
        if (code === -32601) {
          throw new BridgeError("CONTRACT_VIOLATION", `SSE_UNSUPPORTED:${msg}`);
        }
        if (code === -32001) {
          throw new BridgeError("CONTRACT_VIOLATION", `SSE_NOT_FOUND:${msg}`);
        }
        throw new BridgeError("TARGET_UNAVAILABLE", `A2A ${method} stream error (${code ?? "error"}): ${msg}`);
      }
      const result = asRecord(envelope?.result) ?? envelope;
      if (!result) return false;

      // 1. Wrapped or direct Message
      const msgObj =
        asRecord(result.message) ??
        (result.kind === "message" || (Array.isArray(result.parts) && !result.status && !result.artifact)
          ? result
          : null);
      if (msgObj) {
        immediateMessage = {
          kind: "message",
          messageId: readString(msgObj, "messageId") ?? readString(msgObj, "message_id") ?? randomUUID(),
          contextId: readString(msgObj, "contextId") ?? readString(msgObj, "context_id") ?? contextId,
          replyText: extractMessageText(msgObj),
        };
        return true;
      }

      // 2. Wrapped or direct Task snapshot
      const taskObj =
        asRecord(result.task) ??
        (result.kind === "task" || (readString(result, "id") && asRecord(result.status) && !result.statusUpdate)
          ? result
          : null);
      if (taskObj) {
        const parsedTask = parseTaskObservation(taskObj);
        if (parsedTask.kind === "task") {
          taskId = parsedTask.taskId;
          contextId = parsedTask.contextId ?? contextId;
          state = parsedTask.state;
          if (parsedTask.errorMessage) errorMessage = parsedTask.errorMessage;
          if (Array.isArray(taskObj.artifacts)) {
            for (const rawArt of taskObj.artifacts) {
              const art = asRecord(rawArt);
              if (art) recordArtifact(art, false);
            }
          }
          if (parsedTask.replyText && artifactOrder.length === 0) {
            statusMessageText = parsedTask.replyText;
          }
          return state !== "running";
        }
      }

      // 3. Status update (v1.0 `statusUpdate` or v0.3 `kind: "status-update"`)
      const statusUpdate =
        asRecord(result.statusUpdate) ?? (result.kind === "status-update" ? result : null);
      if (statusUpdate) {
        taskId = readString(statusUpdate, "taskId") ?? readString(statusUpdate, "task_id") ?? taskId;
        contextId = readString(statusUpdate, "contextId") ?? readString(statusUpdate, "context_id") ?? contextId;
        const status = asRecord(statusUpdate.status);
        if (status) {
          state = normalizeTaskState(status.state);
          const msgTxt = extractMessageText(status.message);
          if (msgTxt) statusMessageText = msgTxt;
          if (state === "failed" || state === "auth_required") {
            errorMessage = msgTxt || `Remote A2A task ended in state "${String(status.state ?? state)}".`;
          }
        }
        return statusUpdate.final === true || state !== "running";
      }

      // 4. Artifact update (v1.0 `artifactUpdate` or v0.3 `kind: "artifact-update"`)
      const artifactUpdate =
        asRecord(result.artifactUpdate) ?? (result.kind === "artifact-update" ? result : null);
      if (artifactUpdate) {
        taskId = readString(artifactUpdate, "taskId") ?? readString(artifactUpdate, "task_id") ?? taskId;
        contextId = readString(artifactUpdate, "contextId") ?? readString(artifactUpdate, "context_id") ?? contextId;
        const artifact = asRecord(artifactUpdate.artifact);
        if (artifact) {
          recordArtifact(artifact, artifactUpdate.append === true);
        }
      }
      return false;
    };

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let totalStreamBytes = 0;
    let terminalReached = false;
    try {
      while (!terminalReached) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value) {
          totalStreamBytes += value.byteLength;
          if (totalStreamBytes > MAX_A2A_SSE_TOTAL_BYTES) {
            controller.abort();
            throw new BridgeError(
              "CONTRACT_VIOLATION",
              `A2A SSE stream "${method}" exceeded maximum total size (${MAX_A2A_SSE_TOTAL_BYTES} bytes).`,
            );
          }
          buffer += decoder.decode(value, { stream: true });
          if (Buffer.byteLength(buffer, "utf8") > MAX_A2A_SSE_FRAME_BYTES) {
            controller.abort();
            throw new BridgeError(
              "CONTRACT_VIOLATION",
              `A2A SSE stream "${method}" exceeded maximum frame size (${MAX_A2A_SSE_FRAME_BYTES} bytes) without delimiter.`,
            );
          }
        }
        for (;;) {
          const match = /\r?\n\r?\n/.exec(buffer);
          if (!match) break;
          const rawEvent = buffer.slice(0, match.index);
          buffer = buffer.slice(match.index + match[0].length);
          const dataLines = rawEvent
            .split(/\r?\n/)
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trimStart());
          if (dataLines.length > 0) {
            if (handleFramePayload(dataLines.join("\n"))) {
              terminalReached = true;
              break;
            }
          }
        }
      }
      if (!terminalReached && buffer.trim().length > 0) {
        const dataLines = buffer
          .split(/\r?\n/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart());
        if (dataLines.length > 0) {
          handleFramePayload(dataLines.join("\n"));
        }
      }
    } catch (err) {
      if (err instanceof BridgeError) {
        if (err.message.startsWith("SSE_UNSUPPORTED:")) return { kind: "unsupported" };
        if (err.message.startsWith("SSE_NOT_FOUND:")) return { kind: "not_found" };
        throw err;
      }
      // Abort (waitBudgetMs expiry) or mid-stream network drop after taskId was captured:
      // return the latest observed taskId so the bridge persists runId and reconnects via SubscribeToTask.
      if (!taskId && !immediateMessage) {
        throw new BridgeError(
          "TARGET_UNAVAILABLE",
          `A2A SSE stream "${method}" disconnected before receiving task identity: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    } finally {
      clearTimeout(budgetTimer);
      try {
        await reader.cancel();
      } catch {
        // ignore cancel errors on already-closed streams
      }
    }

    if (immediateMessage) {
      immediateMessage.a2aObserved = this.buildA2AObserved(
        card,
        "sse",
        requestedExtensions,
        activatedExtensions,
      );
      return immediateMessage;
    }

    if (!taskId) {
      throw new BridgeError(
        "TARGET_UNAVAILABLE",
        `A2A SSE stream "${method}" closed without returning a taskId or message.`,
      );
    }

    const artifactText = artifactOrder.map((id) => artifactChunks.get(id) ?? "").filter(Boolean).join("\n\n").trim();
    const candidates = [artifactText, statusMessageText ?? ""].filter(Boolean);
    const withFence = candidates.find((text) => /```handoff-result\s*[\s\S]*?```/i.test(text));
    const replyText = (withFence ?? candidates.join("\n\n").trim()) || undefined;

    return {
      kind: "task",
      taskId,
      contextId,
      state,
      replyText,
      ...(verifiedArtifacts.length > 0 ? { verifiedArtifacts } : {}),
      ...(errorMessage ? { errorMessage } : {}),
      a2aObserved: this.buildA2AObserved(
        card,
        "sse",
        requestedExtensions,
        activatedExtensions,
        verifiedArtifacts,
      ),
    };
  }

  async sendMessage(params: {
    messageId: string;
    promptText: string;
    contextId?: string;
    handoffId: string;
  }): Promise<A2ATurnObservation> {
    const card = await this.discoverAgentCard();
    const method = card.protocolVersion === "1.0" ? "SendMessage" : "message/send";
    const rpcParams = this.buildSendRpcParams(card, params, false);

    const res = await this.rpcCall(card, method, rpcParams);
    if (res.error) {
      throw new BridgeError(
        "TARGET_UNAVAILABLE",
        `A2A ${method} failed (${res.error.code ?? "error"}): ${res.error.message}`,
      );
    }
    const obs = parseSendResult(res.result);
    obs.a2aObserved = this.buildA2AObserved(
      card,
      "poll",
      res.requestedExtensions,
      res.activatedExtensions,
      obs.kind === "task" ? obs.verifiedArtifacts : undefined,
    );
    return obs;
  }

  async sendMessageStream(params: {
    messageId: string;
    promptText: string;
    contextId?: string;
    handoffId: string;
    waitBudgetMs: number;
  }): Promise<A2AStreamAttemptResult> {
    const card = await this.discoverAgentCard();
    const method = card.protocolVersion === "1.0" ? "SendStreamingMessage" : "message/stream";
    const rpcParams = this.buildSendRpcParams(card, params, true);
    return await this.consumeSseStream(card, method, rpcParams, {
      waitBudgetMs: params.waitBudgetMs,
      knownContextId: params.contextId,
    });
  }

  async subscribeToTask(params: {
    taskId: string;
    contextId?: string;
    waitBudgetMs: number;
  }): Promise<A2AStreamAttemptResult> {
    const card = await this.discoverAgentCard();
    const method = card.protocolVersion === "1.0" ? "SubscribeToTask" : "tasks/resubscribe";
    const obs = await this.consumeSseStream(card, method, { id: params.taskId }, {
      waitBudgetMs: params.waitBudgetMs,
      knownTaskId: params.taskId,
      knownContextId: params.contextId,
    });
    // If resubscribe observed terminal completion without replaying earlier artifacts, fetch canonical GetTask once.
    if (obs.kind === "task" && obs.state === "completed" && !obs.replyText) {
      const fetched = await this.getTask(params.taskId);
      if (fetched.kind === "task") {
        return {
          ...fetched,
          a2aObserved: obs.a2aObserved
            ? {
                ...obs.a2aObserved,
                ...(fetched.verifiedArtifacts?.length
                  ? { verifiedArtifacts: fetched.verifiedArtifacts }
                  : {}),
              }
            : fetched.a2aObserved,
        };
      }
    }
    return obs;
  }

  async getTask(taskId: string): Promise<A2ATurnObservation | { kind: "not_found" }> {
    const card = await this.discoverAgentCard();
    const method = card.protocolVersion === "1.0" ? "GetTask" : "tasks/get";
    const res = await this.rpcCall(card, method, { id: taskId });
    if (res.error) {
      // -32001 is standard A2A TaskNotFoundError
      if (res.error.code === -32001 || /not\s*found/i.test(res.error.message)) {
        return { kind: "not_found" };
      }
      throw new BridgeError(
        "TARGET_UNAVAILABLE",
        `A2A ${method} failed (${res.error.code ?? "error"}): ${res.error.message}`,
      );
    }
    const record = asRecord(res.result);
    if (!record) {
      throw new BridgeError("TARGET_UNAVAILABLE", `A2A ${method} returned an empty result.`);
    }
    const obs = parseTaskObservation(record);
    obs.a2aObserved = this.buildA2AObserved(
      card,
      "poll",
      res.requestedExtensions,
      res.activatedExtensions,
      obs.kind === "task" ? obs.verifiedArtifacts : undefined,
    );
    return obs;
  }

  /** Attempt crash-recovery reconciliation by searching ListTasks for the exact user messageId. */
  async findTaskByMessageId(params: {
    messageId: string;
    contextId?: string;
  }): Promise<A2ATurnObservation | undefined> {
    const card = await this.discoverAgentCard();
    if (card.protocolVersion !== "1.0") {
      return undefined;
    }
    const res = await this.rpcCall(card, "ListTasks", {
      ...(params.contextId ? { contextId: params.contextId } : {}),
      includeArtifacts: true,
      historyLength: 20,
    });
    if (res.error) {
      return undefined;
    }
    const body = asRecord(res.result);
    if (!Array.isArray(body?.tasks)) {
      return undefined;
    }
    const matching = body.tasks.map(asRecord).filter((task): task is Record<string, unknown> => {
      if (!task || !Array.isArray(task.history)) return false;
      return task.history.some((entryValue) => {
        const entry = asRecord(entryValue);
        const msgId = readString(entry, "messageId") ?? readString(entry, "message_id");
        return Boolean(entry && isUserRole(entry.role) && msgId === params.messageId);
      });
    });
    if (matching.length !== 1) {
      return undefined;
    }
    return parseTaskObservation(matching[0]!);
  }

  async cancelTask(taskId: string): Promise<boolean> {
    const card = await this.discoverAgentCard();
    const method = card.protocolVersion === "1.0" ? "CancelTask" : "tasks/cancel";
    const res = await this.rpcCall(card, method, { id: taskId });
    if (res.error) {
      return false;
    }
    const record = asRecord(res.result);
    if (!record) return false;
    const obs = parseTaskObservation(record);
    return obs.kind === "task" && obs.state === "canceled";
  }
}
