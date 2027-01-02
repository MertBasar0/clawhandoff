import assert from "node:assert/strict";
import { closeSync, existsSync, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync } from "node:fs";
import { basename, extname, isAbsolute, join, posix, relative, resolve, sep, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { BridgeError } from "./types.js";
import {
  CLAUDE_DESIGN_ARTIFACT_TYPE_SLUG,
  type ClaudeDesignCanvasInput,
  type ClaudeDesignFileSpec,
  type DesignFileKind,
  type NormalizedDesignCanvasConfig,
  type NormalizedDesignFile,
  type NormalizedDesignOutputTarget,
} from "./claude-design-types.js";

const WINDOWS_DRIVE_RE = /^[a-zA-Z]:[\\/]/;
const MSYS_DRIVE_RE = /^\/\/?([a-zA-Z])\/(.*)$/;
const EXTENDED_WIN_DRIVE_RE = /^\\\\\?\\([a-zA-Z]:\\.*)$/;

export function isWindowsStylePath(raw: string): boolean {
  return (
    WINDOWS_DRIVE_RE.test(raw) ||
    EXTENDED_WIN_DRIVE_RE.test(raw) ||
    raw.startsWith("\\\\")
  );
}

/**
 * Strip `file://` URL wrapper, normalize Windows or POSIX paths cleanly against an optional
 * verified workspace root, and produce both a display canonical path and a match key.
 * Never folds different directories with the same basename together.
 */
export function normalizeDesignPath(
  rawInput: string,
  workspaceRoot?: string,
): { canonicalPath: string; matchKey: string; displayName: string } {
  let raw = rawInput.trim();
  if (!raw || /[\u0000-\u001f\u007f]/.test(raw)) {
    throw new BridgeError("INVALID_INPUT", `Invalid design file path "${rawInput}".`);
  }

  if (/^file:\/\//i.test(raw)) {
    try {
      const parsed = new URL(raw);
      // Decode file:///E:/path or file:///tmp/path cleanly on both Windows and Linux.
      const decodedPathname = decodeURIComponent(parsed.pathname);
      if (/^\/[a-zA-Z]:\//.test(decodedPathname)) {
        raw = decodedPathname.slice(1).replace(/\//g, "\\");
      } else if (parsed.host && parsed.host !== "localhost") {
        raw = `\\\\${parsed.host}${decodedPathname.replace(/\//g, "\\")}`;
      } else {
        raw = process.platform === "win32" && WINDOWS_DRIVE_RE.test(decodedPathname.slice(1))
          ? decodedPathname.slice(1).replace(/\//g, "\\")
          : decodedPathname;
      }
    } catch {
      try {
        raw = fileURLToPath(raw);
      } catch {
        throw new BridgeError("INVALID_INPUT", `Malformed file URL "${rawInput}".`);
      }
    }
  }

  const extendedMatch = EXTENDED_WIN_DRIVE_RE.exec(raw);
  if (extendedMatch) {
    raw = extendedMatch[1]!;
  }

  const workspaceIsWin = workspaceRoot !== undefined && isWindowsStylePath(workspaceRoot);

  // Support MSYS / Git-Bash style `/e/foo/bar` or `//e/foo/bar` when comparing against a Windows workspace.
  const msysMatch = MSYS_DRIVE_RE.exec(raw);
  if (msysMatch && (workspaceIsWin || process.platform === "win32")) {
    raw = `${msysMatch[1]!.toUpperCase()}:\\${msysMatch[2]!.replace(/\//g, "\\")}`;
  }

  const useWin = isWindowsStylePath(raw) || (!raw.startsWith("/") && workspaceIsWin);
  if (useWin) {
    const cleanRoot = workspaceRoot && isWindowsStylePath(workspaceRoot)
      ? win32.normalize(workspaceRoot.replace(/\//g, "\\"))
      : undefined;
    const withBackslashes = raw.replace(/\//g, "\\");
    const resolved = win32.isAbsolute(withBackslashes)
      ? win32.normalize(withBackslashes)
      : cleanRoot
        ? win32.resolve(cleanRoot, withBackslashes)
        : win32.normalize(withBackslashes);
    // Normalize drive letter uppercase for display, full lowercase for Windows case-insensitive match key.
    const driveNormalized = /^[a-z]:/.test(resolved)
      ? resolved[0]!.toUpperCase() + resolved.slice(1)
      : resolved;
    const trimmed = driveNormalized.length > 3 ? driveNormalized.replace(/\\+$/, "") : driveNormalized;
    return {
      canonicalPath: trimmed,
      matchKey: `win:${trimmed.toLowerCase()}`,
      displayName: win32.basename(trimmed),
    };
  }

  const cleanRoot = workspaceRoot && workspaceRoot.startsWith("/")
    ? posix.normalize(workspaceRoot)
    : undefined;
  const withSlashes = raw.replace(/\\/g, "/");
  const resolved = posix.isAbsolute(withSlashes)
    ? posix.normalize(withSlashes)
    : cleanRoot
      ? posix.resolve(cleanRoot, withSlashes)
      : posix.normalize(withSlashes);
  const trimmed = resolved.length > 1 ? resolved.replace(/\/+$/, "") : resolved;
  return {
    canonicalPath: trimmed,
    matchKey: `posix:${trimmed}`,
    displayName: posix.basename(trimmed),
  };
}

export function sameCanonicalPath(a: string, b: string, workspaceRoot?: string): boolean {
  try {
    return (
      normalizeDesignPath(a, workspaceRoot).matchKey ===
      normalizeDesignPath(b, workspaceRoot).matchKey
    );
  } catch {
    return false;
  }
}

/**
 * Checks whether canonical `candidateKey` equals or resides inside canonical `rootKey`.
 * Operates strictly on normalized `win:` / `posix:` match keys without path-prefix false matches.
 */
export function isCanonicalPathWithin(candidateKey: string, rootKey: string): boolean {
  if (candidateKey.startsWith("win:") && rootKey.startsWith("win:")) {
    const cand = candidateKey.slice(4);
    const root = rootKey.slice(4);
    if (cand === root) return true;
    const prefix = root.endsWith("\\") ? root : `${root}\\`;
    return cand.startsWith(prefix);
  }
  if (candidateKey.startsWith("posix:") && rootKey.startsWith("posix:")) {
    const cand = candidateKey.slice(6);
    const root = rootKey.slice(6);
    if (cand === root) return true;
    const prefix = root === "/" || root.endsWith("/") ? root : `${root}/`;
    return cand.startsWith(prefix);
  }
  return false;
}

/**
 * Checks whether canonical `candidateKey` is strictly inside canonical directory `dirKey`
 * (never equal to the directory itself).
 */
export function isStrictlyWithinCanonicalDir(candidateKey: string, dirKey: string): boolean {
  return candidateKey !== dirKey && isCanonicalPathWithin(candidateKey, dirKey);
}

/**
 * Normalizes explicit task-associated output file paths and requires every target file to live
 * strictly inside `workspaceRoot`.
 */
export function normalizeDesignOutputFiles(
  paths: ReadonlyArray<string>,
  workspaceRoot: string,
): NormalizedDesignOutputTarget[] {
  const rootNorm = normalizeDesignPath(workspaceRoot);
  const result: NormalizedDesignOutputTarget[] = [];
  const seen = new Set<string>();
  for (const raw of paths) {
    const norm = normalizeDesignPath(raw, workspaceRoot);
    if (!isStrictlyWithinCanonicalDir(norm.matchKey, rootNorm.matchKey)) {
      throw new BridgeError(
        "INVALID_INPUT",
        `Declared outputFile "${raw}" (${norm.canonicalPath}) must be a file inside workspaceRoot "${rootNorm.canonicalPath}".`,
      );
    }
    if (seen.has(norm.matchKey)) {
      throw new BridgeError(
        "INVALID_INPUT",
        `Duplicate outputFile in task contract: "${raw}" (${norm.canonicalPath}).`,
      );
    }
    seen.add(norm.matchKey);
    result.push({
      requestedPath: raw,
      canonicalPath: norm.canonicalPath,
      matchKey: norm.matchKey,
    });
  }
  return result;
}

/**
 * Normalizes dedicated design-output directories and requires every directory to be a proper
 * subdirectory of `workspaceRoot` (never outside workspaceRoot, and never workspaceRoot itself
 * so unrelated workspace files like `notes/status.txt` cannot be treated as design outputs).
 */
export function normalizeDesignOutputDirectories(
  dirs: ReadonlyArray<string>,
  workspaceRoot: string,
): NormalizedDesignOutputTarget[] {
  const rootNorm = normalizeDesignPath(workspaceRoot);
  const result: NormalizedDesignOutputTarget[] = [];
  const seen = new Set<string>();
  for (const raw of dirs) {
    const norm = normalizeDesignPath(raw, workspaceRoot);
    if (!isStrictlyWithinCanonicalDir(norm.matchKey, rootNorm.matchKey)) {
      throw new BridgeError(
        "INVALID_INPUT",
        `Declared outputDirectory "${raw}" (${norm.canonicalPath}) must be a dedicated subdirectory strictly inside workspaceRoot "${rootNorm.canonicalPath}".`,
      );
    }
    if (seen.has(norm.matchKey)) {
      throw new BridgeError(
        "INVALID_INPUT",
        `Duplicate outputDirectory in task contract: "${raw}" (${norm.canonicalPath}).`,
      );
    }
    seen.add(norm.matchKey);
    result.push({
      requestedPath: raw,
      canonicalPath: norm.canonicalPath,
      matchKey: norm.matchKey,
    });
  }
  return result;
}

/**
 * Normalizes optional `designCanvas` input (`true` or `{ enabled?, title?, typeSlug? }`) into
 * a deterministic contract shape so any Claude Desktop Code tab wakes the official "Yapılar -> Tasarım"
 * container (`bcd2878f-a88d-4094-a616-8e39d8a5fd8a` by default).
 */
export function normalizeDesignCanvasConfig(
  input: ClaudeDesignCanvasInput | undefined,
  fallbackTitle: string,
): NormalizedDesignCanvasConfig | undefined {
  if (input === undefined || input === false) return undefined;
  if (typeof input === "object" && input.enabled === false) return undefined;
  const explicitTitle =
    typeof input === "object" && input.title !== undefined ? input.title.trim() : undefined;
  if (explicitTitle !== undefined && explicitTitle.length === 0) {
    throw new BridgeError("INVALID_INPUT", "designCanvas.title must not be empty when specified.");
  }
  const typeSlug =
    typeof input === "object" && input.typeSlug !== undefined
      ? input.typeSlug.trim()
      : CLAUDE_DESIGN_ARTIFACT_TYPE_SLUG;
  if (!typeSlug || !/^[A-Za-z0-9._-]{3,128}$/.test(typeSlug)) {
    throw new BridgeError(
      "INVALID_INPUT",
      `Invalid designCanvas.typeSlug "${typeSlug}". Expected an alphanumeric/UUID artifact type slug.`,
    );
  }
  const title = explicitTitle ?? (fallbackTitle.trim() || "Design Canvas");
  return {
    enabled: true,
    title,
    ...(explicitTitle !== undefined ? { explicitTitle } : {}),
    typeSlug,
  };
}

export function inferDesignFileKind(
  filePath: string,
  explicitKind?: DesignFileKind,
): DesignFileKind {
  if (explicitKind) return explicitKind;
  const ext = extname(filePath).toLowerCase();
  if (ext === ".html" || ext === ".htm") return "html";
  if ([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".svg", ".ico"].includes(ext)) {
    return "image";
  }
  const base = basename(filePath).toLowerCase();
  if (base.includes("brief") || ext === ".md" || ext === ".txt") {
    return base.includes("brief") ? "brief" : "file";
  }
  return "file";
}

export function normalizeDesignFiles(
  files: ReadonlyArray<string | ClaudeDesignFileSpec>,
  workspaceRoot: string,
): NormalizedDesignFile[] {
  const result: NormalizedDesignFile[] = [];
  const seen = new Set<string>();
  for (const item of files) {
    const spec: ClaudeDesignFileSpec = typeof item === "string" ? { path: item } : item;
    const normalized = normalizeDesignPath(spec.path, workspaceRoot);
    if (seen.has(normalized.matchKey)) {
      throw new BridgeError(
        "INVALID_INPUT",
        `Duplicate design file in task file list: "${spec.path}" (${normalized.canonicalPath}).`,
      );
    }
    seen.add(normalized.matchKey);
    result.push({
      requestedPath: spec.path,
      canonicalPath: normalized.canonicalPath,
      matchKey: normalized.matchKey,
      displayName: normalized.displayName,
      kind: inferDesignFileKind(normalized.canonicalPath, spec.kind),
      ...(spec.label ? { label: spec.label } : {}),
    });
  }
  return result;
}

/** Bounded regular-file read checking inode/size stability across read (from 2026-12-08). */
export function stableReadFile(
  filePath: string,
  limit = 4 * 1024 * 1024,
  mode: "strict" | "receiver-transcript" = "strict",
): { bytes: Buffer; identity: string; realPath: string } {
  const realPath = realpathSync.native(filePath);
  const fd = openSync(realPath, "r");
  try {
    let previous: Buffer | undefined;
    for (let attempt = 0; ; attempt++) {
      const s = fstatSync(fd, { bigint: true });
      const named = lstatSync(realPath, { bigint: true });
      assert(
        s.isFile() && s.dev === named.dev && s.ino === named.ino && s.size <= BigInt(limit),
        `Untrusted or oversized file: ${filePath}`,
      );
      const bytes = Buffer.alloc(Number(s.size));
      let offset = 0;
      while (offset < bytes.length) {
        const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
        assert(count > 0, "File shrank during read");
        offset += count;
      }
      const end = fstatSync(fd, { bigint: true });
      const current = lstatSync(realPath, { bigint: true });
      assert(current.dev === s.dev && current.ino === s.ino, "File changed during read");
      if (previous) {
        assert(bytes.length > previous.length && bytes.subarray(0, previous.length).equals(previous),
          "File changed during read");
      }
      // A busy receiver may append between the two stats. Never accept that
      // sample: reread the same descriptor and require an unchanged prefix.
      if (mode === "receiver-transcript" && end.size > s.size && attempt < 2) {
        previous = bytes;
        continue;
      }
      assert(
        end.size === s.size &&
          end.mtimeNs === s.mtimeNs &&
          end.ctimeNs === s.ctimeNs,
        "File changed during read",
      );
      return { bytes, identity: `${s.dev}/${s.ino}`, realPath };
    }
  } finally {
    closeSync(fd);
  }
}

function isWithinDir(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep));
}

/**
 * Safely locates `local_<uuid>.json` metadata files under `sessionDirectory` (flat or nested
 * `<account>/<org>/local_<uuid>.json`, up to depth 4) without escaping realpath root.
 */
export function discoverMetadataFiles(sessionDirectory: string): Map<string, string> {
  const found = new Map<string, string>();
  if (!existsSync(sessionDirectory)) return found;
  const rootReal = realpathSync.native(sessionDirectory);
  const localFileRe = /^(local_[0-9a-f-]{36})\.json$/i;

  const walk = (dir: string, depth: number): void => {
    if (depth > 4) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        const subReal = realpathSync.native(full);
        if (isWithinDir(rootReal, subReal)) walk(subReal, depth + 1);
      } else if (entry.isFile()) {
        const match = localFileRe.exec(entry.name);
        if (!match) continue;
        const fileReal = realpathSync.native(full);
        if (!isWithinDir(rootReal, fileReal)) continue;
        const id = match[1]!;
        if (found.has(id)) {
          throw new BridgeError(
            "TARGET_UNAVAILABLE",
            `Duplicate Claude Desktop metadata files found for session "${id}".`,
          );
        }
        found.set(id, fileReal);
      }
    }
  };
  walk(rootReal, 0);
  return found;
}

/**
 * Safely locates `<cliSessionId>.jsonl` across configured `transcriptDirectories`
 * (supports both flat transcript dirs and nested `~/.claude/projects/<slug>/<uuid>.jsonl`).
 */
export function locateTranscriptFile(
  transcriptDirectories: readonly string[],
  cliSessionId: string,
): string | undefined {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(cliSessionId)) {
    throw new BridgeError("INVALID_INPUT", `Invalid Claude CLI session UUID "${cliSessionId}".`);
  }
  const targetName = `${cliSessionId}.jsonl`;
  const matches = new Set<string>();

  for (const dir of transcriptDirectories) {
    if (!existsSync(dir)) continue;
    const rootReal = realpathSync.native(dir);
    const direct = join(rootReal, targetName);
    if (existsSync(direct) && !lstatSync(direct).isSymbolicLink()) {
      const fileReal = realpathSync.native(direct);
      if (isWithinDir(rootReal, fileReal)) matches.add(fileReal);
    }
    let entries;
    try {
      entries = readdirSync(rootReal, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const subReal = realpathSync.native(join(rootReal, entry.name));
      if (!isWithinDir(rootReal, subReal)) continue;
      const nested = join(subReal, targetName);
      if (existsSync(nested) && !lstatSync(nested).isSymbolicLink()) {
        const fileReal = realpathSync.native(nested);
        if (isWithinDir(rootReal, fileReal)) matches.add(fileReal);
      }
    }
  }

  if (matches.size > 1) {
    throw new BridgeError(
      "TARGET_UNAVAILABLE",
      `Ambiguous transcripts: found ${matches.size} files for Claude CLI session "${cliSessionId}".`,
    );
  }
  return [...matches][0];
}
