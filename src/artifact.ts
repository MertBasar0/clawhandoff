import { createHash } from "node:crypto";
import type { HandoffMode, ObservedResult, ReportedResult } from "./types.js";

export const MAX_ARTIFACT_BYTES = 262_144;
export const MAX_ARTIFACT_REPLY_BYTES = 512 * 1024;

export type ArtifactMode = Extract<HandoffMode, "produce_artifact" | "review_artifact">;

export function isArtifactMode(mode: HandoffMode | undefined): mode is ArtifactMode {
  return mode === "produce_artifact" || mode === "review_artifact";
}

export function artifactBeginSentinel(turnId: string): string {
  return `<<<CLAWHANDOFF-ARTIFACT-BEGIN:${turnId}>>>`;
}

export function artifactEndSentinel(turnId: string): string {
  return `<<<CLAWHANDOFF-ARTIFACT-END:${turnId}>>>`;
}

export type ArtifactExtraction =
  | { ok: true; text: string; bytes: number; sha256: string; trailingText: string }
  | { ok: false; reason: string };

/** Offsets of every line that starts with the marker. Only "\n" ends a line. */
function markerLines(text: string, marker: string): number[] {
  const found: number[] = [];
  for (let at = text.indexOf(marker); at >= 0; at = text.indexOf(marker, at + marker.length)) {
    if (at === 0 || text[at - 1] === "\n") found.push(at);
  }
  return found;
}

/** The offset after a marker's line ending, or undefined when anything else shares its line. */
function afterMarkerLine(text: string, end: number): number | undefined {
  if (end === text.length) return end;
  if (text[end] === "\n") return end + 1;
  if (text.startsWith("\r\n", end)) return end + 2;
  return undefined;
}

/** Extracts the exact body between this turn's sentinel lines, without normalizing any byte. */
export function extractTurnArtifact(rawReplyText: string, turnId: string): ArtifactExtraction {
  const begin = artifactBeginSentinel(turnId);
  const end = artifactEndSentinel(turnId);
  const begins = markerLines(rawReplyText, begin);
  const ends = markerLines(rawReplyText, end);
  if (begins.length !== 1 || ends.length !== 1) {
    return {
      ok: false,
      // Without the turn ID, so that a repeated failure is recognized as the same blocker.
      reason: `Expected exactly one BEGIN and one END sentinel line for this turn, found ${begins.length} and ${ends.length}.`,
    };
  }
  const endAt = ends[0]!;
  const bodyStart = afterMarkerLine(rawReplyText, begins[0]! + begin.length);
  const trailingStart = afterMarkerLine(rawReplyText, endAt + end.length);
  if (bodyStart === undefined || trailingStart === undefined) {
    return { ok: false, reason: "A sentinel line contains text other than the sentinel." };
  }
  if (bodyStart > endAt) {
    return { ok: false, reason: "The END sentinel line precedes the BEGIN sentinel line." };
  }
  const text = rawReplyText.slice(bodyStart, endAt);
  if (!text) return { ok: false, reason: "The artifact body is empty." };
  if (text.includes("\0")) return { ok: false, reason: "The artifact body contains a NUL byte." };
  // With the u flag this matches only unpaired surrogates, which UTF-8 cannot represent.
  if (/\p{Surrogate}/u.test(text)) return { ok: false, reason: "The artifact body is not well-formed Unicode." };
  const body = Buffer.from(text, "utf8");
  if (body.length > MAX_ARTIFACT_BYTES) {
    return {
      ok: false,
      reason: `The artifact body is ${body.length} bytes; the limit is ${MAX_ARTIFACT_BYTES}.`,
    };
  }
  return {
    ok: true,
    text,
    bytes: body.length,
    sha256: createHash("sha256").update(body).digest("hex"),
    trailingText: rawReplyText.slice(trailingStart),
  };
}

/** A PASS counts only when it is unqualified and came from a session with verifiably no tools. */
export function isAttestedReviewPass(reported?: ReportedResult, observed?: ObservedResult): boolean {
  return (
    reported?.verdict === "PASS" &&
    reported.disposition === "completed" &&
    reported.blockers.length === 0 &&
    observed?.claudeCli?.toolsAttested === true &&
    observed.claudeCli.tools?.length === 0
  );
}
