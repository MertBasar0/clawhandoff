# Releasing `clawhandoff`

Every `clawhandoff` release publishes the same verified commit across three synchronized distribution channels:

1. **GitHub** — `main` commit + annotated Git tag (`vX.Y.Z`) + GitHub Release (with release notes and clean `.tgz` asset)
2. **ClawHub** — `@mertbasar0/clawhandoff` (`code-plugin`), `@mertbasar0/handoff-coordinator` (`template`), and `autonomous-handoff` (`skill`), all linked to the exact `main` commit SHA
3. **npm (`registry.npmjs.org`)** — `@mertbasar0/clawhandoff@X.Y.Z` (`publishConfig.access = "public"`)

## 1. Version & Preflight Gates

Keep these 6 version references identical (`X.Y.Z`):

- `package.json`
- `openclaw.plugin.json`
- `plugins/clawhandoff-antigravity/plugin.json`
- `src/version.ts` (`BRIDGE_VERSION`)
- `templates/handoff-coordinator/package.json`
- `templates/handoff-coordinator/CLAW.md` (`@mertbasar0/clawhandoff` dependency version)

Keep `skills/autonomous-handoff/SKILL.md` and `templates/handoff-coordinator/workspace/skills/autonomous-handoff/SKILL.md` byte-identical, and keep `acpx` out of `package.json` dependencies and `node_modules/`.

Run the full preflight gate:

```sh
pnpm run release:check
pnpm run typecheck
pnpm run build
pnpm test
```

## 2. Clean Pack & Plugin Inspector Validation

Pack outside the repository (so `.tgz` and `reports/` are never left in the working tree) and run ClawHub's Plugin Inspector:

```powershell
$out = Join-Path $env:TEMP "clawhandoff-release"
New-Item -ItemType Directory -Force -Path $out | Out-Null
npm pack --pack-destination $out
Push-Location templates/handoff-coordinator; npm pack --pack-destination $out; Pop-Location

$extract = Join-Path $out "extract"
New-Item -ItemType Directory -Force -Path $extract | Out-Null
tar -xzf (Join-Path $out "mertbasar0-clawhandoff-X.Y.Z.tgz") -C $extract
npx --yes clawhub --no-input package validate --out (Join-Path $out "reports") (Join-Path $extract "package")
```

Confirm `Breakages: 0`, `Warnings: 0`, `Findings: none`.

## 3. GitHub Commit, Tag & Release

```sh
git push origin main
SHA=$(git rev-parse HEAD)
git tag -a vX.Y.Z "$SHA" -m "Release vX.Y.Z"
git push origin vX.Y.Z
gh release create vX.Y.Z "$out/mertbasar0-clawhandoff-X.Y.Z.tgz" \
  --repo MertBasar0/clawhandoff \
  --title "vX.Y.Z" \
  --notes-file release-notes.md
```

## 4. ClawHub Publish (3 Artifacts)

```sh
npx --yes clawhub --no-input package publish "$out/mertbasar0-clawhandoff-X.Y.Z.tgz" \
  --family code-plugin --name "@mertbasar0/clawhandoff" --display-name "ClawHandoff" \
  --owner mertbasar0 --version X.Y.Z --tags latest \
  --source-repo MertBasar0/clawhandoff --source-commit "$SHA" --source-ref main \
  --changelog "vX.Y.Z: ..."

npx --yes clawhub --no-input package publish "$out/mertbasar0-handoff-coordinator-X.Y.Z.tgz" \
  --family template --name "@mertbasar0/handoff-coordinator" --display-name "Handoff Coordinator" \
  --owner mertbasar0 --version X.Y.Z --tags latest \
  --source-repo MertBasar0/clawhandoff --source-commit "$SHA" --source-ref main \
  --source-path templates/handoff-coordinator \
  --changelog "vX.Y.Z: ..."

npx --yes clawhub --no-input publish skills/autonomous-handoff \
  --slug autonomous-handoff --name "Autonomous Handoff" \
  --owner mertbasar0 --version X.Y.Z --tags latest \
  --source-repo MertBasar0/clawhandoff --source-commit "$SHA" --source-ref main \
  --source-path skills/autonomous-handoff \
  --changelog "vX.Y.Z: ..."
```

## 5. npm Publish

Publish the exact verified tarball (or from the clean repo root) with interactive 2FA approval:

```sh
npm publish "$out/mertbasar0-clawhandoff-X.Y.Z.tgz"
```

Verify live availability across all three channels:

```sh
gh release view vX.Y.Z --repo MertBasar0/clawhandoff
npx --yes clawhub --no-input package inspect @mertbasar0/clawhandoff --json
npm view @mertbasar0/clawhandoff version dist-tags
```
