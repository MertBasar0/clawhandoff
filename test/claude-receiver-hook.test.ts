import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { buildClaudeReceiverPolicy } from "../src/claude-receiver-hook.js";

const hook = fileURLToPath(new URL("../src/claude-receiver-hook.js", import.meta.url));
const cliEntry = resolve(process.cwd(), "dist/cli.js");

function binding(path: string) {
  const { dev, ino } = lstatSync(path, { bigint: true });
  return { path, dev: String(dev), ino: String(ino) };
}

function setup(t: TestContext) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "claude-receiver-scope-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const dir = (...names: string[]) => {
    const path = join(base, ...names);
    mkdirSync(path, { recursive: true });
    return path;
  };
  const cwd = dir("workspace");
  const output = dir("workspace", "output");
  const inputs = dir("input");
  const policyFile = join(dir("trusted"), "scope.json");
  const policy = {
    version: 1,
    sessionId: randomUUID(),
    cwd,
    writeRoots: [binding(output)],
    readRoots: [binding(inputs)],
  };
  function seal(value: unknown) {
    const raw = JSON.stringify(value);
    writeFileSync(policyFile, raw);
    return createHash("sha256").update(raw).digest("hex");
  }
  const digest = seal(policy);
  function raw(input: string, pin = digest, entry = hook) {
    const result = spawnSync(process.execPath, [entry, policyFile, pin], {
      input,
      encoding: "utf8",
      timeout: 10_000,
    });
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    assert.equal(result.stdout, "");
    assert.ok(result.status === 0 || result.status === 2);
    if (result.status === 2) assert.match(result.stderr, /^Clawhandoff receiver denied the tool:/);
    else assert.equal(result.stderr, "");
    return result.status;
  }
  function event(tool: string, fields: Record<string, unknown>, extra: Record<string, unknown> = {}) {
    return {
      hook_event_name: "PreToolUse",
      session_id: policy.sessionId,
      cwd,
      tool_name: tool,
      tool_input: fields,
      ...extra,
    };
  }
  function run(tool: string, fields: Record<string, unknown>, extra: Record<string, unknown> = {}) {
    return raw(JSON.stringify(event(tool, fields, extra)));
  }
  function write(file: string, content = "new contents") {
    const decision = run("Write", { file_path: file, content });
    if (decision === 0) writeFileSync(file, content);
    return decision;
  }
  function edit(file: string, before: string, after: string) {
    const decision = run("Edit", { file_path: file, old_string: before, new_string: after });
    if (decision === 0) writeFileSync(file, readFileSync(file, "utf8").replace(before, after));
    return decision;
  }
  return { base, cwd, inputs, output, policyFile, policy, digest, dir, seal, raw, event, run, write, edit };
}

test("approved native Write/Edit/Read use blank stdout and the host's usual permissions", (t) => {
  const f = setup(t);
  const file = join(f.dir("workspace", "output", "sub"), "result.txt");
  assert.equal(f.write(file, "first"), 0);
  assert.equal(f.edit(file, "first", "second"), 0);
  assert.equal(f.run("Read", { file_path: file }), 0);
  assert.equal(readFileSync(file, "utf8"), "second");
  const input = join(f.inputs, "source.txt");
  writeFileSync(input, "read-only source");
  assert.equal(f.run("Read", { file_path: input, offset: 1, limit: 20 }), 0);
  assert.equal(f.write(input), 2);
  assert.equal(readFileSync(input, "utf8"), "read-only source");
});

test("out-of-scope edits to protected memory files are denied; synthetic memory files survive", (t) => {
  const f = setup(t);
  const memory = f.dir("fake-home", ".claude", "projects", "workspace", "memory");
  const one = join(memory, "project-notes.md");
  const two = join(memory, "MEMORY.md");
  for (const file of [one, two]) writeFileSync(file, "original");
  for (const file of [one, one, two]) assert.equal(f.edit(file, "original", "changed"), 2);
  assert.equal(readFileSync(one, "utf8"), "original");
  assert.equal(readFileSync(two, "utf8"), "original");
});

test("policy covers only the original main receiver, session and CWD", (t) => {
  const f = setup(t);
  const file = { file_path: join(f.output, "test"), content: "sample" };
  for (const extra of [
    { session_id: randomUUID() },
    { cwd: f.inputs },
    { agent_id: "nested" },
    { agent_type: "custom" },
    { agent_transcript_path: "other" },
    { hook_event_name: "PostToolUse" },
  ]) {
    assert.equal(f.run("Write", file, extra), 2);
  }
});

test("indirect, renamed and unknown tools and unexpected arguments block before execution", (t) => {
  const f = setup(t);
  const file = { file_path: join(f.output, "test"), content: "sample" };
  for (const tool of [
    "Bash",
    "PowerShell",
    "Agent",
    "Task",
    "NotebookEdit",
    "MultiEdit",
    "Skill",
    "mcp__files__write",
    "write",
    "FutureTool",
  ]) {
    assert.equal(f.run(tool, file), 2);
  }
  assert.equal(f.run("Write", { ...file, destination: join(f.base, "other") }), 2);
  assert.equal(f.run("Edit", { file_path: file.file_path, old_string: "" }), 2);
});

test("traversal, prefix siblings, absent parents and product control files are rejected", (t) => {
  const f = setup(t);
  const forbidden = [
    f.output + sep + ".." + sep + "result",
    join(f.cwd, "output-2", "result"),
    f.output,
    join(f.output, "absent", "result"),
    join(f.output, ".mcp.json"),
    join(f.output, "CLAUDE.md"),
    join(f.dir("workspace", "output", ".claude"), "settings.local.json"),
    f.policyFile,
    "relative.txt",
    join(f.output, "report") + ":stream",
  ];
  for (const file of forbidden) assert.equal(f.write(file), 2);
  assert.equal(existsSync(join(f.output, "absent")), false);
  assert.equal(JSON.parse(readFileSync(f.policyFile, "utf8")).sessionId, f.policy.sessionId);
});

test("hardlinks and redirected parent directories cannot write into the outside canary", (t) => {
  const f = setup(t);
  const external = join(f.inputs, "outside");
  writeFileSync(external, "untouched");
  const alias = join(f.output, "hardlink");
  linkSync(external, alias);
  assert.equal(f.write(alias), 2);
  const redirected = join(f.output, "redirected");
  symlinkSync(f.inputs, redirected, process.platform === "win32" ? "junction" : "dir");
  assert.equal(f.write(join(redirected, "new")), 2);
  assert.equal(existsSync(join(f.inputs, "new")), false);
  assert.equal(readFileSync(external, "utf8"), "untouched");
});

test("persisted policy and original root identity are rechecked on each separate hook process", (t) => {
  const f = setup(t);
  const file = join(f.output, "before");
  assert.equal(f.write(file, "ok"), 0);
  renameSync(f.output, f.output + "-original");
  mkdirSync(f.output);
  assert.equal(f.write(file), 2);
  assert.equal(existsSync(file), false);
  assert.equal(readFileSync(join(f.output + "-original", "before"), "utf8"), "ok");
});

test("modified, missing, invalid and overly broad policy never falls through", (t) => {
  const f = setup(t);
  const raw = JSON.stringify(f.event("Write", { file_path: join(f.output, "result"), content: "ok" }));
  const broad = f.seal({ ...f.policy, writeRoots: [binding(f.base)] });
  assert.equal(f.raw(raw), 2);
  assert.equal(f.raw(raw, broad), 2);
  const unknown = f.seal({ ...f.policy, allowShell: true });
  assert.equal(f.raw(raw, unknown), 2);
  writeFileSync(f.policyFile, "{");
  assert.equal(f.raw(raw), 2);
  rmSync(f.policyFile);
  assert.equal(f.raw(raw), 2);
});

test("malformed or oversized input blocks with a reason and no content is echoed", (t) => {
  const f = setup(t);
  assert.equal(f.raw("this is not a hook record"), 2);
  assert.equal(f.raw(" "), 2);
  assert.equal(f.raw(JSON.stringify({ a: "x".repeat(2 * 1024 * 1024) })), 2);
});

test("buildClaudeReceiverPolicy and CLI receiver-hook print-policy produce working pinned policies", (t) => {
  const f = setup(t);
  const sessionId = randomUUID();
  const generated = buildClaudeReceiverPolicy({
    sessionId,
    cwd: f.cwd,
    writeRoots: [f.output],
    readRoots: [f.inputs],
    policyFilePath: f.policyFile,
  });
  assert.equal(generated.policy.version, 1);
  assert.equal(generated.policy.sessionId, sessionId);
  assert.match(generated.sha256, /^[0-9a-f]{64}$/);
  assert.equal(generated.hooksFragment.hooks.PreToolUse[0]!.hooks[0]!.onFailure, "block");
  assert.equal(generated.hooksFragment.hooks.PreToolUse[0]!.hooks[0]!.args[2], generated.sha256);

  writeFileSync(f.policyFile, generated.policyJson);
  const okEvent = JSON.stringify({
    hook_event_name: "PreToolUse",
    session_id: sessionId,
    cwd: f.cwd,
    tool_name: "Write",
    tool_input: { file_path: join(f.output, "generated.txt"), content: "ok" },
  });
  assert.equal(f.raw(okEvent, generated.sha256), 0);

  const cli = spawnSync(
    process.execPath,
    [
      cliEntry,
      "receiver-hook",
      "print-policy",
      "--session-id",
      sessionId,
      "--cwd",
      f.cwd,
      "--write-root",
      f.output,
      "--read-root",
      f.inputs,
      "--policy-file",
      f.policyFile,
    ],
    { encoding: "utf8", timeout: 10_000 },
  );
  assert.equal(cli.status, 0, cli.stderr);
  const parsed = JSON.parse(cli.stdout) as { sha256: string; policy: { sessionId: string } };
  assert.equal(parsed.policy.sessionId, sessionId);
  assert.equal(parsed.sha256, generated.sha256);
});
