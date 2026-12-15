import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const bwrap = "/usr/bin/bwrap";
const thisModule = fileURLToPath(import.meta.url);
const enter = "--enter-receiver-sandbox";
const systemTrees = [
  "/bin",
  "/boot",
  "/dev",
  "/etc",
  "/lib",
  "/lib32",
  "/lib64",
  "/libx32",
  "/media",
  "/mnt",
  "/opt",
  "/proc",
  "/root",
  "/run",
  "/sbin",
  "/snap",
  "/sys",
  "/usr",
  "/var",
];
const localFileSystems = new Set([
  "ext2",
  "ext3",
  "ext4",
  "xfs",
  "btrfs",
  "f2fs",
  "zfs",
  "tmpfs",
  "ramfs",
  "overlay",
]);

function within(path: string, root: string): boolean {
  return path === root || path.startsWith(root + "/");
}

function checkPath(path: string): void {
  if (typeof path !== "string" || !isAbsolute(path) || resolve(path) !== path || /[\x00-\x1f\x7f]/u.test(path)) {
    throw new Error("A receiver path must be absolute and canonical.");
  }
}

// Only permit local filesystems whose regular-file link counts and type bits we can check.
function mounts(): { path: string; type: string }[] {
  return readFileSync("/proc/self/mountinfo", "utf8")
    .trimEnd()
    .split("\n")
    .map((line) => {
      const [fields, details] = line.split(" - ");
      const rawPath = fields?.split(" ")[4];
      const type = details?.split(" ")[0];
      if (!rawPath || !type) throw new Error("Cannot verify receiver mount table.");
      return {
        path: rawPath.replace(/\\([0-7]{3})/gu, (_, octal: string) => String.fromCharCode(parseInt(octal, 8))),
        type,
      };
    });
}

function verifyTree(fd: number): void {
  const pending = [`/proc/self/fd/${fd}`];
  while (pending.length) {
    const directory = pending.pop()!;
    for (const entry of readdirSync(directory, { encoding: "buffer" })) {
      const name = entry.toString("utf8");
      if (!entry.equals(Buffer.from(name))) throw new Error("Receiver directory contains a non-UTF-8 filename.");
      const path = join(directory, name);
      const info = lstatSync(path, { bigint: true });
      if (info.isDirectory()) pending.push(path);
      else if (!info.isFile() || info.nlink !== 1n) {
        throw new Error("Receiver directory contains a symlink, hard-linked file or special node.");
      }
    }
  }
}

type Identities = Record<string, string>;

function inspect(roots: readonly string[], cwd: string | undefined, fds: number[]): Identities {
  if (process.platform !== "linux") throw new Error("Receiver write confinement requires Linux Bubblewrap.");
  if (!Array.isArray(roots) || roots.length < 1 || roots.length > 16) {
    throw new Error("Expected one to sixteen receiver write roots.");
  }
  const mountTable = mounts();
  const identities: Identities = Object.create(null);
  function pin(path: string): void {
    if (identities[path] !== undefined) return;
    const item = lstatSync(path, { bigint: true });
    if (!item.isDirectory()) throw new Error("Receiver paths and their ancestors must be real directories.");
    identities[path] = `${item.dev}:${item.ino}`;
    if (path !== "/") pin(dirname(path));
  }
  for (const root of roots) {
    checkPath(root);
    if (
      ["/", "/tmp", "/home"].includes(root) ||
      /^\/home\/[^/]+$/u.test(root) ||
      systemTrees.some((path) => within(root, path)) ||
      realpathSync.native(root) !== root
    ) {
      throw new Error("A protected system path or symlink cannot be a receiver write root.");
    }
    if (
      roots.some((other) => other !== root && within(root, other)) ||
      roots.indexOf(root) !== roots.lastIndexOf(root)
    ) {
      throw new Error("Receiver write roots must be distinct and disjoint.");
    }
    const containing = mountTable
      .filter((m) => m.path === "/" || within(root, m.path))
      .sort((a, b) => b.path.length - a.path.length);
    if (
      !containing[0] ||
      !localFileSystems.has(containing[0].type) ||
      mountTable.some((m) => m.path === root || within(m.path, root))
    ) {
      throw new Error("Receiver write root requires a local directory with no mount point at or below it.");
    }
    pin(root);
    const fd = openSync(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    fds.push(fd);
    const item = fstatSync(fd, { bigint: true });
    if (identities[root] !== `${item.dev}:${item.ino}`) throw new Error("Receiver write root changed during inspection.");
    verifyTree(fd);
  }
  if (cwd !== undefined) {
    checkPath(cwd);
    if (!roots.some((root) => within(cwd, root)) || realpathSync.native(cwd) !== cwd) {
      throw new Error("Receiver cwd must be inside a write root.");
    }
    pin(cwd);
  }
  return identities;
}

function snapshot(roots: readonly string[], cwd?: string): Identities {
  const fds: number[] = [];
  try {
    return inspect(roots, cwd, fds);
  } finally {
    for (const fd of fds) closeSync(fd);
  }
}

export function validateReceiverRoots(roots: readonly string[]): void {
  snapshot(roots);
}

function fingerprint(roots: readonly string[], cwd: string, identities: Identities): string {
  const entries = Object.keys(identities)
    .sort()
    .map((path) => [path, identities[path]]);
  return createHash("sha256")
    .update(JSON.stringify([1, [...roots].sort(), cwd, entries]))
    .digest("hex");
}

export function receiverRootsPin(roots: readonly string[], cwd: string): string {
  return fingerprint(roots, cwd, snapshot(roots, cwd));
}

interface Launch {
  roots: string[];
  cwd: string;
  command: string;
  args: string[];
  identities: Identities;
}

export function receiverSandboxPlan(
  roots: readonly string[],
  cwd: string,
  command: string,
  args: readonly string[],
  expectedPin?: string,
): { command: string; args: string[] } {
  const identities = snapshot(roots, cwd);
  if (expectedPin !== undefined && fingerprint(roots, cwd, identities) !== expectedPin) {
    throw new Error("Receiver directory identity no longer matches the admitted write scope.");
  }
  accessSync(bwrap, constants.X_OK);
  if (!command || command.includes("\0") || args.some((arg) => typeof arg !== "string" || arg.includes("\0"))) {
    throw new Error("Invalid receiver executable or argument.");
  }
  const launch: Launch = { roots: [...roots], cwd, command, args: [...args], identities };
  // The caller starts this helper with an empty environment and only three stdio pipes.
  return { command: process.execPath, args: [thisModule, enter, JSON.stringify(launch)] };
}

function run(launch: Launch): number {
  const fds: number[] = [];
  try {
    const actual = inspect(launch.roots, launch.cwd, fds);
    if (
      Object.keys(actual).length !== Object.keys(launch.identities).length ||
      Object.entries(actual).some(([key, value]) => value !== launch.identities[key])
    ) {
      throw new Error("Receiver directory identity changed before startup.");
    }
    const args = [
      "--unshare-all",
      "--unshare-user",
      "--disable-userns",
      "--die-with-parent",
      "--new-session",
      "--cap-drop",
      "ALL",
      "--clearenv",
      "--setenv",
      "PATH",
      "/usr/bin:/bin",
      "--setenv",
      "HOME",
      "/tmp",
      "--setenv",
      "TMPDIR",
      "/tmp",
      "--ro-bind",
      "/usr",
      "/usr",
      "--symlink",
      "usr/lib",
      "/lib",
      "--symlink",
      "usr/lib64",
      "/lib64",
      "--symlink",
      "usr/bin",
      "/bin",
      "--proc",
      "/proc",
      "--dev",
      "/dev",
      "--tmpfs",
      "/tmp",
    ];
    // bwrap opens the pinned objects by fd, never by their mutable host names.
    launch.roots.forEach((path, i) => args.push("--bind-fd", String(i + 3), path));
    args.push("--remount-ro", "/", "--chdir", launch.cwd, "--", launch.command, ...launch.args);
    const child = spawnSync(bwrap, args, { env: {}, stdio: ["inherit", "inherit", "inherit", ...fds] });
    if (child.error) throw child.error;
    return child.status ?? 1;
  } finally {
    for (const fd of fds) closeSync(fd);
  }
}

function isDirectEntry(): boolean {
  const arg = process.argv[1];
  if (!arg) return false;
  try {
    const lhs = realpathSync.native(arg);
    const rhs = realpathSync.native(thisModule);
    return process.platform === "win32" ? lhs.toLowerCase() === rhs.toLowerCase() : lhs === rhs;
  } catch {
    const lhs = resolve(arg);
    return process.platform === "win32" ? lhs.toLowerCase() === thisModule.toLowerCase() : lhs === thisModule;
  }
}

if (isDirectEntry() && process.argv[2] === enter) {
  try {
    process.exitCode = run(JSON.parse(process.argv[3]!) as Launch);
  } catch (error) {
    process.stderr.write(`Receiver confinement failed: ${String(error)}\n`);
    process.exitCode = 1;
  }
}
