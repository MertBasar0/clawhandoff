import { createHash } from "node:crypto";
import { closeSync, fstatSync, lstatSync, openSync, readFileSync, readSync, realpathSync } from "node:fs";
import { isAbsolute, join, parse, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

// The command hook returns no permission override. All failures use Claude's blocking exit code.
const inputLimit = 2 * 1024 * 1024;
const policyLimit = 64 * 1024;
const ownFile = fileURLToPath(import.meta.url);
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const protectedNames = new Set([".claude", ".claude.json", "claude.md", ".mcp.json", ".git", ".clawhandoff"]);

export interface ClaudeReceiverBoundRoot {
  path: string;
  dev: string;
  ino: string;
}

export interface ClaudeReceiverPolicy {
  version: 1;
  sessionId: string;
  cwd: string;
  writeRoots: ClaudeReceiverBoundRoot[];
  readRoots: ClaudeReceiverBoundRoot[];
}

export interface GeneratedClaudeReceiverPolicy {
  policy: ClaudeReceiverPolicy;
  policyJson: string;
  sha256: string;
  hooksFragment: {
    hooks: {
      PreToolUse: Array<{
        hooks: Array<{
          type: "command";
          command: string;
          args: [string, string, string];
          timeout: number;
          onFailure: "block";
        }>;
      }>;
    };
  };
}

class Refusal extends Error {}

function requireCondition(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new Refusal(reason);
}

function record(value: unknown): Record<string, unknown> {
  requireCondition(value !== null && typeof value === "object" && !Array.isArray(value), "invalid record");
  return value as Record<string, unknown>;
}

function onlyKeys(obj: Record<string, unknown>, keys: string[]): void {
  requireCondition(Object.keys(obj).every((key) => keys.includes(key)), "unknown field");
}

function pathParts(raw: unknown): { path: string; root: string; parts: string[] } {
  requireCondition(typeof raw === "string" && raw.length <= 4096 && isAbsolute(raw), "absolute path required");
  const root = parse(raw).root;
  requireCondition(process.platform === "win32" ? /^[a-z]:\\$/i.test(root) : root === "/", "local path required");
  const parts = raw.slice(root.length).split(sep);
  requireCondition(
    parts.length <= 128 &&
      parts.every((part) => part.length > 0 && part !== "." && part !== ".." && !/[\x00-\x1f\x7f\\:]/u.test(part)),
    "ambiguous path",
  );
  if (process.platform === "win32") {
    requireCondition(
      parts.every(
        (part) =>
          !/[. ]$|[<>"/|?*~]/u.test(part) &&
          !/^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/iu.test(part),
      ),
      "unsupported Windows path",
    );
  }
  return { path: raw, root, parts };
}

function isWithin(parent: string, file: string): boolean {
  return parent === file || file.startsWith(parent + sep);
}

type Kind = "dir" | "file" | "new-or-file";

function verifyPath(raw: unknown, kind: Kind, protect: boolean): string {
  const { path, root, parts } = pathParts(raw);
  let cursor = root;
  for (const [index, part] of parts.entries()) {
    if (protect) requireCondition(!protectedNames.has(part.toLowerCase()), "protected path");
    cursor = join(cursor, part);
    const leaf = index === parts.length - 1;
    const stat = lstatSync(cursor, { bigint: true, throwIfNoEntry: false });
    if (!stat && leaf && kind === "new-or-file") return path;
    requireCondition(
      stat && !stat.isSymbolicLink() && realpathSync.native(cursor) === cursor,
      "missing or aliased path",
    );
    if (!leaf || kind === "dir") requireCondition(stat.isDirectory(), "directory required");
    else requireCondition(stat.isFile() && stat.nlink === 1n, "single regular file required");
  }
  return path;
}

function readSyncBytes(fd: number, bytes: Buffer): number {
  let count = 0;
  while (count < bytes.length) {
    const n = readSync(fd, bytes, count, bytes.length - count, null);
    if (!n) break;
    count += n;
  }
  return count;
}

function readPolicy(file: string, digest: string): Record<string, unknown> {
  requireCondition(/^[0-9a-f]{64}$/.test(digest), "invalid policy digest");
  verifyPath(file, "file", false);
  const fd = openSync(file, "r");
  try {
    const st = fstatSync(fd);
    requireCondition(st.isFile() && st.nlink === 1 && st.size > 0 && st.size <= policyLimit, "invalid policy file");
    const bytes = Buffer.alloc(st.size);
    // Read only the size of the descriptor checked above.
    const count = readSyncBytes(fd, bytes);
    requireCondition(
      count === st.size &&
        fstatSync(fd).size === st.size &&
        createHash("sha256").update(bytes).digest("hex") === digest,
      "policy digest mismatch",
    );
    return record(JSON.parse(bytes.toString("utf8")));
  } finally {
    closeSync(fd);
  }
}

function boundRoot(raw: unknown): string {
  const root = record(raw);
  onlyKeys(root, ["path", "dev", "ino"]);
  const path = verifyPath(root.path, "dir", true);
  const stat = lstatSync(path, { bigint: true });
  requireCondition(stat.ino > 0n && root.dev === String(stat.dev) && root.ino === String(stat.ino), "directory identity mismatch");
  return path;
}

function checkedRoots(raw: unknown, minimum: number): string[] {
  requireCondition(Array.isArray(raw) && raw.length >= minimum && raw.length <= 32, "invalid root list");
  return raw.map(boundRoot);
}

function checkMounts(root: string, target: string): void {
  // Linux bind mounts can share the parent's device number and report an ordinary realpath.
  if (process.platform !== "linux") return;
  const mounts = readFileSync("/proc/self/mountinfo", "utf8").trim().split("\n");
  for (const entry of mounts) {
    const encoded = entry.split(" ")[4];
    requireCondition(encoded && encoded.startsWith("/"), "unreadable mount table");
    const mount = encoded.replace(/\\([0-7]{3})/g, (_, n: string) => String.fromCharCode(parseInt(n, 8)));
    requireCondition(mount === root || !isWithin(root, mount) || !isWithin(mount, target), "nested mount");
  }
}

export function checkClaudeReceiverTool(policyFile: string, digest: string, input: unknown): void {
  const policy = readPolicy(policyFile, digest);
  onlyKeys(policy, ["version", "sessionId", "cwd", "writeRoots", "readRoots"]);
  requireCondition(policy.version === 1 && typeof policy.sessionId === "string" && uuid.test(policy.sessionId), "invalid policy");
  const cwd = verifyPath(policy.cwd, "dir", true);
  const writeRoots = checkedRoots(policy.writeRoots, 1);
  const readRoots = checkedRoots(policy.readRoots ?? [], 0);
  for (const root of writeRoots) {
    requireCondition(![cwd, policyFile, ownFile, process.execPath].some((file) => isWithin(root, file)), "writable control path");
  }
  const event = record(input);
  requireCondition(
    event.hook_event_name === "PreToolUse" &&
      event.session_id === policy.sessionId &&
      event.cwd === cwd &&
      !("agent_id" in event) &&
      !("agent_type" in event) &&
      !("agent_transcript_path" in event),
    "unexpected receiver",
  );
  const tool = event.tool_name;
  requireCondition(tool === "Read" || tool === "Edit" || tool === "Write", "tool outside receiver scope");
  const fields = record(event.tool_input);
  if (tool === "Read") {
    onlyKeys(fields, ["file_path", "offset", "limit", "pages"]);
    for (const value of [fields.offset, fields.limit]) {
      requireCondition(value === undefined || (typeof value === "number" && Number.isSafeInteger(value) && value >= 0), "invalid read");
    }
    requireCondition(fields.pages === undefined || typeof fields.pages === "string", "invalid read");
  }
  if (tool === "Write") {
    onlyKeys(fields, ["file_path", "content"]);
    requireCondition(typeof fields.content === "string", "invalid write");
  }
  if (tool === "Edit") {
    onlyKeys(fields, ["file_path", "old_string", "new_string", "replace_all"]);
    requireCondition(
      typeof fields.old_string === "string" &&
        typeof fields.new_string === "string" &&
        (fields.replace_all === undefined || typeof fields.replace_all === "boolean"),
      "invalid edit",
    );
  }
  const file = pathParts(fields.file_path).path;
  const allowed = (tool === "Read" ? [...writeRoots, ...readRoots] : writeRoots).find(
    (root) => file !== root && isWithin(root, file),
  );
  requireCondition(allowed, "path outside receiver scope");
  checkMounts(allowed, file);
  verifyPath(file, tool === "Write" ? "new-or-file" : "file", true);
}

function bindDirectoryRoot(rawPath: string): ClaudeReceiverBoundRoot {
  const canonical = realpathSync.native(resolve(rawPath));
  const verified = verifyPath(canonical, "dir", true);
  const stat = lstatSync(verified, { bigint: true });
  requireCondition(stat.ino > 0n, "directory inode unavailable");
  return {
    path: verified,
    dev: String(stat.dev),
    ino: String(stat.ino),
  };
}

/**
 * Generates an operator-pinned policy JSON document, its SHA-256 digest, and the matching
 * Claude Code synchronous `PreToolUse` command hook snippet.
 */
export function buildClaudeReceiverPolicy(params: {
  sessionId: string;
  cwd: string;
  writeRoots: readonly string[];
  readRoots?: readonly string[];
  policyFilePath?: string;
  hookScriptPath?: string;
  nodeExecutable?: string;
}): GeneratedClaudeReceiverPolicy {
  requireCondition(typeof params.sessionId === "string" && uuid.test(params.sessionId), "invalid sessionId UUID");
  requireCondition(
    Array.isArray(params.writeRoots) && params.writeRoots.length >= 1 && params.writeRoots.length <= 32,
    "expected 1 to 32 writeRoots",
  );
  const rawReadRoots = params.readRoots ?? [];
  requireCondition(Array.isArray(rawReadRoots) && rawReadRoots.length <= 32, "expected 0 to 32 readRoots");

  const canonicalCwd = verifyPath(realpathSync.native(resolve(params.cwd)), "dir", true);
  const writeRoots = params.writeRoots.map(bindDirectoryRoot);
  const readRoots = rawReadRoots.map(bindDirectoryRoot);
  const hookScriptPath = params.hookScriptPath ?? ownFile;
  const nodeExecutable = params.nodeExecutable ?? process.execPath;
  const policyFilePath = params.policyFilePath ?? "<path-to-policy.json>";

  const controlPaths = [canonicalCwd, ownFile, hookScriptPath, nodeExecutable, process.execPath];
  if (params.policyFilePath) {
    controlPaths.push(resolve(params.policyFilePath));
  }
  for (const root of writeRoots) {
    requireCondition(
      !controlPaths.some((file) => isWithin(root.path, file)),
      "writable root must not contain cwd, policy file, hook script, or node executable",
    );
  }

  const policy: ClaudeReceiverPolicy = {
    version: 1,
    sessionId: params.sessionId,
    cwd: canonicalCwd,
    writeRoots,
    readRoots,
  };
  const policyJson = `${JSON.stringify(policy, null, 2)}\n`;
  const sha256 = createHash("sha256").update(policyJson, "utf8").digest("hex");

  return {
    policy,
    policyJson,
    sha256,
    hooksFragment: {
      hooks: {
        PreToolUse: [
          {
            hooks: [
              {
                type: "command",
                command: nodeExecutable,
                args: [hookScriptPath, policyFilePath, sha256],
                timeout: 5,
                onFailure: "block",
              },
            ],
          },
        ],
      },
    },
  };
}

async function runHook(): Promise<void> {
  const args = process.argv.slice(2);
  requireCondition(args.length === 2 && args[0] && args[1], "policy and digest required");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    requireCondition(size <= inputLimit, "event exceeds limit");
    chunks.push(bytes);
  }
  checkClaudeReceiverTool(args[0], args[1], JSON.parse(Buffer.concat(chunks).toString("utf8")));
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
  runHook().catch((error) => {
    process.stderr.write(
      `Clawhandoff receiver denied the tool: ${error instanceof Refusal ? error.message : "invalid or unavailable input"}.\n`,
    );
    process.exitCode = 2;
  });
}
