import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

const execute = promisify(execFile);

// Select the test Main. No Win32 API, live desktop or provider is used.
test("native background history counts transient changes, missing evidence and shared owners", {
  skip: process.platform !== "win32",
}, async t => {
  const root = await mkdtemp(join(tmpdir(), "clawhandoff-focus-unit-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const compiler = join(process.env.SystemRoot!, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
  const output = join(root, "history-tests.exe");
  await execute(compiler, [
    "/nologo", "/noconfig", "/reference:System.dll", "/target:exe", "/main:BackgroundForegroundHistoryTests", "/reference:System.Windows.Forms.dll",
    "/out:" + output, resolve("assets/BackgroundForeground.cs"), resolve("test/fixtures/background-foreground-history.cs"),
  ], { windowsHide: true, timeout: 20_000 });
  const result = await execute(output, [], { windowsHide: true, timeout: 10_000 });
  assert.match(result.stdout, /59 pure foreground checks passed/);
});
