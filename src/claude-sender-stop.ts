import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, linkSync, openSync, unlinkSync, writeFileSync } from "node:fs";
import { z } from "zod";

// Adapted from the 2026-12-08 Clawhandoff claude-sender-stop module.
// Both the native hook process and the coordinator may observe a failure. Only
// these closed categories can enter the diagnostic; authorization uses other receipts.
const stage = z.enum([
  "claimed",
  "configured",
  "initialized",
  "listing",
  "target_verified",
  "intent_recorded",
  "granted",
  "grant_consumed",
  "provider_receipt",
]);

const reason = z.enum([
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
  "receipt_mismatch",
  "control_write_failed",
  "settings_write_failed",
  "spawn_failed",
  "pipe_error",
  "output_limit",
  "invalid_json",
  "invalid_event",
  "invalid_tool_inventory",
  "invalid_send_call",
  "provider_rejected_send",
  "provider_send_timeout",
  "authorization_failed",
  "deadline_expired",
  "process_exited",
  "process_signaled",
  "process_gone",
  "provider_authentication",
  "provider_access_denied",
  "provider_billing",
  "provider_rate_limit",
  "provider_model_unavailable",
  "provider_invalid_request",
  "provider_unavailable",
  "provider_connection",
  "provider_tls_error",
  "provider_request_timeout",
  "provider_client_version",
  "provider_response_limit",
  "provider_error_unclassified",
  "sender_startup_error",
  "sender_argument_error",
  "sender_execution_error",
  "sender_turn_limit",
  "sender_budget_limit",
  "sender_output_retry_limit",
]);

export type ClaudeSenderStopReason = z.infer<typeof reason>;

export const senderStopSchema = z
  .object({
    version: z.literal(1),
    lastStage: stage,
    reason,
    exitCode: z.number().int().nullable().optional(),
    signal: z.enum(["SIGTERM", "SIGKILL", "SIGINT", "SIGABRT", "OTHER"]).optional(),
  })
  .strict();

export type ClaudeSenderStop = z.infer<typeof senderStopSchema>;

export class ClaudeSenderCheckError extends Error {
  constructor(readonly reason: ClaudeSenderStopReason) {
    super(reason);
  }
}

export function checkClaudeSendInput(
  value: unknown,
  body: string,
  summary: string,
  address: string,
): void {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ClaudeSenderCheckError("invalid_send_fields");
  }
  const input = value as Record<string, unknown>;
  const keys = [
    "to",
    "recipient",
    "recipient_kind",
    "type",
    "content",
    "message",
    "summary",
    "notify_when_idle",
  ];
  if (
    Object.keys(input).length !== keys.length ||
    !keys.every((key) => Object.hasOwn(input, key)) ||
    input.recipient_kind !== "name" ||
    input.type !== "message" ||
    input.notify_when_idle !== true
  ) {
    throw new ClaudeSenderCheckError("invalid_send_fields");
  }
  if (input.to !== address || input.recipient !== address) {
    throw new ClaudeSenderCheckError("wrong_recipient");
  }
  if (input.message !== body) {
    throw new ClaudeSenderCheckError("message_mismatch");
  }
  if (input.summary !== summary) {
    throw new ClaudeSenderCheckError("summary_mismatch");
  }
  if (input.content !== body) {
    const characters = Array.from(body);
    const preview49 = characters.slice(0, 49).join("") + "…";
    const preview50 = characters.slice(0, 50).join("") + "…";
    if (characters.length <= 50 || (input.content !== preview49 && input.content !== preview50)) {
      throw new ClaudeSenderCheckError("legacy_content_mismatch");
    }
  }
}

function providerReason(value: unknown): ClaudeSenderStopReason | undefined {
  switch (value) {
    case "authentication_failed":
    case "authentication_error":
    case "no_credential":
    case "token_revoked":
    case "cloud_credential_error":
    case "provider_credentials":
    case "gateway_signin_required":
    case "gateway_session_expired":
    case "invalid_api_key":
    case "invalid_credential_header":
      return "provider_authentication";
    case "oauth_org_not_allowed":
    case "permission_error":
    case "account_on_hold":
    case "verification_required":
    case "gateway_access_denied":
    case "provider_not_allowed":
    case "org_disabled_credential":
    case "api_key_auth_disabled":
    case "safety_monitor_blocked":
    case "dlp_request_denied":
      return "provider_access_denied";
    case "billing_error":
    case "model_requires_usage_credits":
    case "long_context_credits_required":
      return "provider_billing";
    case "rate_limit":
    case "rate_limit_error":
    case "usage_limit_reached":
      return "provider_rate_limit";
    case "model_not_found":
    case "model_unavailable":
    case "no_allowed_fallback":
      return "provider_model_unavailable";
    case "invalid_request":
    case "invalid_request_error":
      return "provider_invalid_request";
    case "overloaded":
    case "overloaded_error":
    case "server_error":
    case "api_error":
      return "provider_unavailable";
    case "connection_failed":
      return "provider_connection";
    case "tls_untrusted_ca":
    case "tls_cert_invalid":
    case "tls_cert_signature_failure":
    case "client_certificate":
      return "provider_tls_error";
    case "request_timeout":
    case "stream_idle_timeout":
    case "no_response":
      return "provider_request_timeout";
    case "claude_code_version_too_old":
    case "cli_version_too_old":
      return "provider_client_version";
    case "max_output_tokens":
      return "provider_response_limit";
    default:
      return undefined;
  }
}

function structuredReason(event: Record<string, unknown>): ClaudeSenderStopReason | undefined {
  for (const key of ["api_error", "api_error_code", "startup_failure_reason", "api_error_type", "error"]) {
    const known = providerReason(event[key]);
    if (known) return known;
  }
  switch (event.api_error_status) {
    case 401:
      return "provider_authentication";
    case 403:
      return "provider_access_denied";
    case 429:
      return "provider_rate_limit";
    case 500:
    case 502:
    case 503:
    case 504:
    case 529:
      return "provider_unavailable";
    default:
      return undefined;
  }
}

function sendFailureReason(result: Record<string, unknown>): ClaudeSenderStopReason {
  for (const key of ["error_code", "code", "reason", "error"]) {
    const val = result[key];
    if (
      val === "tls_untrusted_ca" ||
      val === "tls_cert_invalid" ||
      val === "tls_cert_signature_failure" ||
      val === "client_certificate"
    ) {
      return "provider_tls_error";
    }
    if (val === "connection_failed") {
      return "provider_connection";
    }
    if (
      val === "timeout" ||
      val === "request_timeout" ||
      val === "timed_out" ||
      val === "delivery_timeout" ||
      val === "dialog_expired" ||
      val === "expired"
    ) {
      return "provider_send_timeout";
    }
  }
  return "provider_rejected_send";
}

const argumentMarkers = [
  "error: unknown option ",
  "error: missing required argument ",
  "error: option ",
  "error: required option ",
  "error: unknown command ",
  "error: too many arguments",
];

export class ClaudeSenderOutput {
  private lineCount = 0;
  private byteCount = 0;
  private sendId?: string;
  private providerStop?: ClaudeSenderStopReason;
  private stderrBytesLeft = 8192;
  private stderrPrefix: string | undefined = "";
  private argumentError = false;
  initialized = false;

  constructor(private readonly senderId: string) {}

  acceptStderr(chunk: Buffer): void {
    const length = Math.min(chunk.length, this.stderrBytesLeft);
    this.stderrBytesLeft -= length;
    for (let i = 0; i < length && !this.argumentError; i++) {
      const byte = chunk[i]!;
      if (byte === 10) this.stderrPrefix = "";
      else if (this.stderrPrefix !== undefined) {
        const prefix: string = this.stderrPrefix + String.fromCharCode(byte);
        this.stderrPrefix = argumentMarkers.some((marker) => marker.startsWith(prefix))
          ? prefix
          : undefined;
        this.argumentError = argumentMarkers.includes(prefix);
      }
    }
  }

  stoppedReason(exitCode: number | null): ClaudeSenderStopReason {
    return (
      this.providerStop ??
      (exitCode !== 0 && exitCode !== null && this.argumentError
        ? "sender_argument_error"
        : "process_exited")
    );
  }

  accept(line: string, recordReceipt: (useId: string, messageId: string) => void): void {
    this.byteCount += Buffer.byteLength(line);
    if (++this.lineCount > 2000 || this.byteCount > 4 * 1024 * 1024) {
      throw new ClaudeSenderCheckError("output_limit");
    }
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      throw new ClaudeSenderCheckError("invalid_json");
    }
    const object = (v: unknown): Record<string, unknown> => {
      if (typeof v !== "object" || v === null || Array.isArray(v)) {
        throw new ClaudeSenderCheckError("invalid_event");
      }
      return v as Record<string, unknown>;
    };
    const event = object(raw);
    if (event.session_id !== this.senderId || event.parent_tool_use_id != null) return;
    if (event.type === "assistant") {
      if (event.error != null || event.is_api_error_message === true) {
        this.providerStop = structuredReason(event) ?? "provider_error_unclassified";
        return;
      }
      this.providerStop = undefined;
    }
    if (event.type === "result") {
      switch (event.subtype) {
        case "error_max_turns":
          this.providerStop = "sender_turn_limit";
          break;
        case "error_max_budget_usd":
          this.providerStop = "sender_budget_limit";
          break;
        case "error_max_structured_output_retries":
          this.providerStop = "sender_output_retry_limit";
          break;
        default:
          if (event.is_error === true || event.subtype === "error_during_execution") {
            this.providerStop =
              structuredReason(event) ??
              this.providerStop ??
              (event.startup_failure_reason != null ? "sender_startup_error" : "sender_execution_error");
          } else if (event.subtype === "success" && event.is_error === false) {
            this.providerStop = undefined;
          }
      }
      return;
    }
    if (event.type === "system" && event.subtype === "init") {
      const tools = event.tools;
      if (
        this.initialized ||
        !Array.isArray(tools) ||
        tools.length !== 2 ||
        !tools.includes("ListAgents") ||
        !tools.includes("SendMessage")
      ) {
        throw new ClaudeSenderCheckError("invalid_tool_inventory");
      }
      this.initialized = true;
    }
    if (event.type !== "assistant" && event.type !== "user") return;
    const blocks = object(event.message).content;
    if (!Array.isArray(blocks)) return;
    for (const value of blocks) {
      const block = object(value);
      if (block.type === "tool_use" && block.name === "SendMessage") {
        if (
          !this.initialized ||
          this.sendId ||
          typeof block.id !== "string" ||
          !/^[A-Za-z0-9_-]{1,200}$/.test(block.id)
        ) {
          throw new ClaudeSenderCheckError("invalid_send_call");
        }
        this.sendId = block.id;
      }
      if (this.sendId && block.type === "tool_result" && block.tool_use_id === this.sendId) {
        const resultObj =
          typeof event.tool_use_result === "object" &&
          event.tool_use_result !== null &&
          !Array.isArray(event.tool_use_result)
            ? (event.tool_use_result as Record<string, unknown>)
            : undefined;
        if (block.is_error) {
          throw new ClaudeSenderCheckError(resultObj ? sendFailureReason(resultObj) : "provider_rejected_send");
        }
        const result = object(event.tool_use_result);
        if (result.success !== true) {
          throw new ClaudeSenderCheckError(sendFailureReason(result));
        }
        const messageId = z.string().uuid().safeParse(result.msg_id);
        if (!messageId.success) {
          throw new ClaudeSenderCheckError("receipt_mismatch");
        }
        try {
          recordReceipt(this.sendId, messageId.data);
        } catch {
          throw new ClaudeSenderCheckError("receipt_mismatch");
        }
      }
    }
  }
}

export function writeFirstSenderStop(path: string, value: ClaudeSenderStop): void {
  const bytes = JSON.stringify(senderStopSchema.parse(value));
  const temp = path + "." + randomUUID() + ".tmp";
  const fd = openSync(temp, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, bytes);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    try {
      linkSync(temp, path);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
  } finally {
    unlinkSync(temp);
  }
}
