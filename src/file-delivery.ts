import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  linkSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
  type BigIntStats,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { BridgeError } from "./types.js";

export const DELIVERY_ROOT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

// Windows also reserves the superscript digits, and ignores spaces before the extension.
const WINDOWS_DEVICE = /^(?:con|prn|aux|nul|(?:com|lpt)[1-9\u00b9\u00b2\u00b3]) *(?:\.|$)/i;

/** The staged temp file's identity. After linking, the destination has the same one. */
export interface StagedFile {
  tempPath: string;
  tempDev: string;
  tempIno: string;
}

export interface DeliveryDestination {
  destinationPath: string;
  parentDev: string;
  parentIno: string;
}

/** Stored in create_params_json of a file commit turn, so a crash can be reconciled later. */
export interface FileCommitRecord extends StagedFile, DeliveryDestination {
  kind: "artifact_commit";
  artifactTurnId: string;
  expectedSha256: string;
  bytes: number;
  reviewHandoffId?: string;
  rootId: string;
  relativePath: string;
  /** Set when recovery ran and could not decide. Only then may an operator close the turn. */
  recoveryEscalatedAt?: string;
}

export interface SealedCommitRecord {
  kind: "artifact_commit";
  artifactTurnId: string;
  expectedSha256: string;
  bytes: number;
  reviewHandoffId?: string;
  purpose: string;
}

export type ArtifactCommitRecord = FileCommitRecord | SealedCommitRecord;

export function parseArtifactCommitRecord(raw?: string): ArtifactCommitRecord | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<ArtifactCommitRecord> | null;
    return parsed?.kind === "artifact_commit" ? (parsed as ArtifactCommitRecord) : undefined;
  } catch {
    return undefined;
  }
}

function reject(message: string): never {
  throw new BridgeError("INVALID_CONTRACT_CONFLICT", message);
}

/** Validates a portable root-relative path and returns its segments. */
export function validateDeliveryPath(path: string): string[] {
  const segments = path.split("/");
  for (const segment of segments) {
    const problem =
      !segment ? "an empty segment (leading, trailing or doubled slash)"
      : segment === "." || segment === ".." ? `a "${segment}" segment`
      : /[\\:\u0000-\u001f\u007f]/.test(segment) ? "a backslash, colon or control character"
      : /[. ]$/.test(segment) ? "a segment ending in a dot or space"
      : WINDOWS_DEVICE.test(segment) ? "a reserved Windows device name"
      : segment.toLowerCase() === ".git" ? "a .git segment"
      : undefined;
    if (problem) reject(`Invalid delivery path ${JSON.stringify(path)}: it contains ${problem}.`);
  }
  return segments;
}

function lstatIfExists(path: string): BigIntStats | undefined {
  try {
    return lstatSync(path, { bigint: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw err;
  }
}

/** Requires a real directory: no symlink or junction, with a usable file identity. */
function requirePlainDirectory(path: string): BigIntStats {
  const stat = lstatIfExists(path);
  if (!stat) reject(`Delivery directory "${path}" does not exist. The bridge never creates directories.`);
  if (stat.isSymbolicLink()) reject(`Delivery directory "${path}" is a symlink or junction.`);
  if (!stat.isDirectory()) reject(`Delivery path component "${path}" is not a directory.`);
  if (stat.ino === 0n) reject(`The filesystem of "${path}" does not provide file identities.`);
  return stat;
}

function canonicalPath(path: string): string {
  let real: string;
  try {
    real = realpathSync.native(path);
  } catch {
    real = resolve(path);
  }
  return process.platform === "win32" ? real.toLowerCase() : real;
}

function overlaps(a: string, b: string): boolean {
  const within = (child: string, parent: string) =>
    child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep);
  return within(a, b) || within(b, a);
}

/** Resolves an operator-configured root that is link-free and apart from bridge state and code. */
export function resolveDeliveryRoot(
  rootId: string,
  deliveryRoots: Record<string, string> | undefined,
  protectedPaths: readonly string[],
): string {
  const configured =
    deliveryRoots && Object.hasOwn(deliveryRoots, rootId) ? deliveryRoots[rootId] : undefined;
  if (!configured) reject(`Delivery root "${rootId}" is not configured in deliveryRoots.`);
  if (!isAbsolute(configured)) reject(`Delivery root "${rootId}" must be an absolute path.`);
  const root = resolve(configured);
  for (let dir = root; ; dir = dirname(dir)) {
    if (lstatIfExists(dir)?.isSymbolicLink()) {
      reject(`Delivery root "${rootId}" passes through a symlink or junction at "${dir}". Configure its real path.`);
    }
    if (dirname(dir) === dir) break;
  }
  requirePlainDirectory(root);
  const canonicalRoot = canonicalPath(root);
  if (protectedPaths.some((path) => overlaps(canonicalRoot, canonicalPath(path)))) {
    reject(`Delivery root "${rootId}" overlaps bridge state, its config file or installed program files.`);
  }
  return realpathSync(root);
}

/** Walks from the root to the destination's existing parent and records the parent's identity. */
export function resolveDeliveryDestination(root: string, relativePath: string): DeliveryDestination {
  const segments = validateDeliveryPath(relativePath);
  let parent = root;
  let stat = requirePlainDirectory(parent);
  for (const segment of segments.slice(0, -1)) {
    parent = join(parent, segment);
    stat = requirePlainDirectory(parent);
  }
  // Windows short names (GIT~1) can alias a directory that the text check cannot recognize.
  const realSegments = relative(realpathSync.native(root), realpathSync.native(parent)).split(sep);
  if (realSegments.some((segment) => segment.toLowerCase() === ".git")) {
    reject(`Delivery path ${JSON.stringify(relativePath)} resolves inside a .git directory.`);
  }
  return {
    destinationPath: join(parent, segments.at(-1)!),
    parentDev: String(stat.dev),
    parentIno: String(stat.ino),
  };
}

function isStagedFile(path: string, staged: StagedFile): boolean {
  const stat = lstatIfExists(path);
  return (
    stat !== undefined &&
    stat.isFile() &&
    String(stat.dev) === staged.tempDev &&
    String(stat.ino) === staged.tempIno
  );
}

/** Writes and syncs the artifact to a new random file beside its destination. */
export function stageArtifactFile(destinationPath: string, text: string): StagedFile {
  const tempPath = join(dirname(destinationPath), `.clawhandoff-${randomUUID()}.tmp`);
  try {
    const fd = openSync(tempPath, "wx");
    try {
      writeFileSync(fd, text, "utf8");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    const stat = lstatSync(tempPath, { bigint: true });
    if (stat.ino === 0n) reject("The destination filesystem does not provide file identities.");
    return { tempPath, tempDev: String(stat.dev), tempIno: String(stat.ino) };
  } catch (err) {
    // An "wx" collision with another file is not ours to delete.
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") unlinkQuietly(tempPath);
    if (err instanceof BridgeError) throw err;
    throw new BridgeError(
      "CONTRACT_VIOLATION",
      `Could not stage the artifact beside "${destinationPath}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function unlinkQuietly(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // Already gone, or left for the next replay or attach.
  }
}

/** Best-effort removal of the temp name, only while it is still the file the bridge staged. */
export function removeStagedFile(staged: StagedFile): void {
  try {
    if (isStagedFile(staged.tempPath, staged)) unlinkQuietly(staged.tempPath);
  } catch {
    // Unreadable now; a later replay can clean it up.
  }
}

function destinationHasDigest(record: FileCommitRecord): boolean {
  const stat = lstatIfExists(record.destinationPath);
  return (
    stat?.size === BigInt(record.bytes) &&
    createHash("sha256").update(readFileSync(record.destinationPath)).digest("hex") === record.expectedSha256
  );
}

function syncDirectory(path: string): void {
  if (process.platform === "win32") return; // Windows cannot open a directory for fsync.
  try {
    const fd = openSync(path, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    // Some filesystems do not support syncing a directory.
  }
}

/**
 * Publishes the staged file under its final name without ever replacing an existing one.
 * Throws RECONCILIATION_UNCERTAIN only when a file it could neither verify nor withdraw may remain.
 */
export function linkStagedArtifact(root: string, record: FileCommitRecord): void {
  const now = resolveDeliveryDestination(root, record.relativePath);
  if (
    now.destinationPath !== record.destinationPath ||
    now.parentDev !== record.parentDev ||
    now.parentIno !== record.parentIno
  ) {
    throw new BridgeError("CONTRACT_VIOLATION", "The destination directory changed while committing.");
  }
  try {
    linkSync(record.tempPath, record.destinationPath);
  } catch (err) {
    // A network filesystem can report an error for a link that did land.
    if (!isStagedFile(record.destinationPath, record)) {
      const { code, message } = err as NodeJS.ErrnoException;
      if (code === "EEXIST") {
        throw new BridgeError(
          "ARTIFACT_DESTINATION_EXISTS",
          `"${record.destinationPath}" already exists. Artifact delivery never overwrites a file.`,
          `Move or remove "${basename(record.destinationPath)}" yourself, then call bridge_artifact_commit again.`,
        );
      }
      throw new BridgeError(
        "CONTRACT_VIOLATION",
        `Could not link the artifact into place (the filesystem must support hard links): ${message}`,
      );
    }
  }
  let problem = "its identity or digest differs from the approved artifact";
  try {
    syncDirectory(dirname(record.destinationPath));
    if (isStagedFile(record.destinationPath, record) && destinationHasDigest(record)) return;
  } catch (err) {
    problem = err instanceof Error ? err.message : String(err);
  }
  try {
    // Withdraw only the name this call just created.
    if (isStagedFile(record.destinationPath, record)) unlinkSync(record.destinationPath);
  } catch {
    throw new BridgeError(
      "RECONCILIATION_UNCERTAIN",
      `"${record.destinationPath}" could not be verified (${problem}) or withdrawn. Attach to this handoff to reconcile it.`,
    );
  }
  throw new BridgeError("CONTRACT_VIOLATION", `The delivered file could not be verified: ${problem}.`);
}

/** Decides an interrupted commit from file identities alone. Never links or writes a destination. */
export function classifyInterruptedCommit(record: FileCommitRecord): "settled" | "failed" | "uncertain" {
  try {
    if (isStagedFile(record.destinationPath, record)) {
      return destinationHasDigest(record) ? "settled" : "uncertain";
    }
    return isStagedFile(record.tempPath, record) ? "failed" : "uncertain";
  } catch {
    return "uncertain";
  }
}
