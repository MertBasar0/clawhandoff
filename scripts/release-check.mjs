#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const root = process.cwd();
const errors = [];

function readJson(relPath) {
  return JSON.parse(readFileSync(resolve(root, relPath), "utf8"));
}

function readText(relPath) {
  return readFileSync(resolve(root, relPath), "utf8");
}

const pkg = readJson("package.json");
const pluginManifest = readJson("openclaw.plugin.json");
const antigravityPluginManifest = readJson("plugins/clawhandoff-antigravity/plugin.json");
const templatePkg = readJson("templates/handoff-coordinator/package.json");
const versionTs = readText("src/version.ts");
const templateClaw = readText("templates/handoff-coordinator/CLAW.md");

const versionTsMatch = versionTs.match(/BRIDGE_VERSION\s*=\s*"([^"]+)"/);
const templateClawMatch = templateClaw.match(
  /ref:\s*"@mertbasar0\/clawhandoff"[\s\S]*?version:\s*"([^"]+)"/,
);

const version = pkg.version;
const versions = {
  "package.json": pkg.version,
  "openclaw.plugin.json": pluginManifest.version,
  "plugins/clawhandoff-antigravity/plugin.json": antigravityPluginManifest.version,
  "src/version.ts": versionTsMatch?.[1] ?? "<missing>",
  "templates/handoff-coordinator/package.json": templatePkg.version,
  "templates/handoff-coordinator/CLAW.md": templateClawMatch?.[1] ?? "<missing>",
};

if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(String(version ?? ""))) {
  errors.push(`Invalid semver in package.json: ${String(version)}`);
}

for (const [file, found] of Object.entries(versions)) {
  if (found !== version) {
    errors.push(`Version mismatch in ${file}: expected ${version}, found ${found}`);
  }
}

if (pkg.publishConfig?.access !== "public") {
  errors.push(`package.json publishConfig.access must be "public" (found ${JSON.stringify(pkg.publishConfig?.access)})`);
}

const deps = Object.keys(pkg.dependencies ?? {});
if (deps.includes("acpx")) {
  errors.push('package.json dependencies must not include optional runtime "acpx".');
}

if (existsSync(resolve(root, "node_modules", "acpx"))) {
  errors.push("node_modules/acpx is installed in workspace; remove it before packing releases.");
}

const primarySkill = readText("skills/autonomous-handoff/SKILL.md").replace(/\r\n/g, "\n");
const templateSkill = readText("templates/handoff-coordinator/workspace/skills/autonomous-handoff/SKILL.md").replace(
  /\r\n/g,
  "\n",
);
if (primarySkill !== templateSkill) {
  errors.push("skills/autonomous-handoff/SKILL.md and templates/handoff-coordinator/workspace/skills/autonomous-handoff/SKILL.md have diverged.");
}

if (errors.length > 0) {
  console.error("release:check FAILED:");
  for (const err of errors) {
    console.error(`  - ${err}`);
  }
  process.exit(1);
}

console.log(`release:check PASS (v${version})`);
console.log(`  versions: ${Object.keys(versions).length}/6 synced -> ${version}`);
console.log(`  publishConfig.access: ${pkg.publishConfig.access}`);
console.log(`  dependencies: ${deps.join(", ")}`);
console.log("  skills sync: OK");
