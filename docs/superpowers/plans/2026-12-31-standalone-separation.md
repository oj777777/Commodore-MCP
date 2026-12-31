# Standalone Commodore MCP Separation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make `oj777777/Commodore-MCP` the canonical, self-contained `commodore-mcp` project with no runtime, source, naming, documentation, or sync connection to the frozen `commodore_studio` monorepo.

**Architecture:** Work only in `/home/adminnna/Documents/commodore-mcp` on the existing `main` history. Perform an in-place identity rename from `commodore-studio-mcp` / `commodore-studio` to `commodore-mcp` while preserving `commodore-studio.json` as the sole legacy project-config filename. Keep version `4.0.0`; update code, tests, fixtures, workflows, docs, and release-asset names; then verify, push `main`, confirm public CI is green, and upload matching new assets to the existing `toolchain-v3.9` release without removing old assets.

**Tech Stack:** TypeScript 5.9, Node 22, Vitest 5, npm pack/package metadata, GitHub Actions, GitHub CLI release assets, Markdown documentation.

**Spec:** `docs/superpowers/specs/2026-12-31-standalone-separation-design.md`

## Global Constraints

- Work only in standalone `/home/adminnna/Documents/commodore-mcp`; never edit `/home/adminnna/Documents/commodore_studio` (frozen at `2748132`) or run extractor sync against it.
- Keep existing `Commodore-MCP` repository, remote `origin` (`oj777777/Commodore-MCP`), `main` branch, and Git history; do not rewrite history or create a new repo.
- Keep package version `4.0.0`; do not create a Git tag and do not `npm publish`.
- Rename MCP identity to `commodore-mcp` / `Commodore MCP`: package, bin/CLI, serverInfo/instructions, client config key `commodore-mcp`, cache root `~/.cache/commodore-mcp`, toolchain cache `<cache>/commodore-mcp/toolchain/<version>`, env prefix `COMMODORE_MCP_`, toolchain archive `commodore-mcp-toolchain-<version>-<platform>-<arch>.tar.gz`, pack tarball `commodore-mcp-4.0.0.tgz`.
- The ONLY allowed old-product token outside archived specs/plans and this guard test is the project config filename `commodore-studio.json` (and `CONFIG_FILE_NAME` constant). Do not add compatibility aliases for old package/bin/CLI/env/client keys/cache/toolchain names.
- Keep GitHub repository URLs pointing at `oj777777/Commodore-MCP`; only the release asset filenames change.
- No new dependencies. Preserve test coverage and assertions; update them to the new identity rather than deleting them.
- Existing `toolchain-v3.9` release must retain old `commodore-studio-toolchain-3.9-*` assets; add four new `commodore-mcp-toolchain-3.9-{linux-x64,darwin-arm64}.tar.gz{,.sha256}` assets.

## Review Focus

- Existing projects with `commodore-studio.json` must still initialize, doctor, and run correctly; no `commodore-mcp.json` migration may be introduced.
- Existing local toolchain caches under old cache dirs are not migrated; new lookups must consistently use `~/.cache/commodore-mcp` and explicit `COMMODORE_MCP_*` env vars, ignoring old env vars.
- `npm pack` and the bin shim must publish/execute `commodore-mcp` and `bin/commodore-mcp.cjs`, with no stale old bin/tarball names in package metadata, scripts, workflows, or lockfile.
- External MCP clients generated/edited by `init` must use the `commodore-mcp` server key and command; docs/README/MANUAL must be self-contained and cannot claim to be generated from or synchronized with a monorepo.
- GitHub toolchain download must resolve the new `commodore-mcp-toolchain-3.9-*` assets from `toolchain-v3.9` after upload while checking the `.sha256` format matches the existing assets.

---

### Task 1: Rename package, bin, CLI, and server identity

**Files:**
- Rename: `bin/commodore-studio-mcp.cjs` -> `bin/commodore-mcp.cjs` (keep shim content)
- Modify: `package.json`, `package-lock.json`, `src/mcp/server.ts`, `src/mcp/cli.ts`, `src/mcp/main.ts`, `scripts/lint-mcp.mjs`, `scripts/sync-version.mjs`
- Test: `src/mcp/server.test.ts`, `src/mcp/cli.test.ts`, `src/mcp/cli-runner.test.ts`, `src/mcp/version.test.ts`

**Interfaces:**
- Produces package name `commodore-mcp`, bin `commodore-mcp` -> `bin/commodore-mcp.cjs`, `SERVER_NAME = 'commodore-mcp'`, and instructions ending `with Commodore MCP.`
- Preserves `MCP_VERSION`/package version `4.0.0`.

- [ ] **Step 1: Add failing identity assertions** in `src/mcp/server.test.ts` (`initialize` `serverInfo.name === 'commodore-mcp'`, instructions mention `Commodore MCP` and not `Commodore Studio`), `src/mcp/cli.test.ts` (usage/help commands `commodore-mcp`, no old CLI string), and package/bin smoke expectation.
- [ ] **Step 2: Run RED** `npx vitest run src/mcp/server.test.ts src/mcp/cli.test.ts src/mcp/version.test.ts src/mcp/cli-runner.test.ts`; expected FAIL on old server/CLI identity.
- [ ] **Step 3: Implement** rename `bin` file, update `package.json`/`package-lock.json` name+bin fields, `src/mcp/server.ts` `SERVER_NAME`/instructions, `src/mcp/cli.ts` usage/help strings, `src/mcp/main.ts` comment, and `scripts/lint-mcp.mjs`/`scripts/sync-version.mjs` expected package/bin/tarball names. Update all assertions in the listed tests (and any exact package expectation surfaced by the test run).
- [ ] **Step 4: Verify GREEN + CLI smoke**:
  `npx vitest run src/mcp/server.test.ts src/mcp/cli.test.ts src/mcp/version.test.ts src/mcp/cli-runner.test.ts`
  `npm run typecheck && npm run lint && npm run build`
  `node bin/commodore-mcp.cjs --version` -> exit 0 and prints `4.0.0`
  `test ! -e bin/commodore-studio-mcp.cjs`
- [ ] **Step 5: Commit** `git add -A && git commit -m "refactor: rename standalone package and CLI identity"`

### Task 2: Rename runtime cache, env vars, client key, and toolchain artifacts

**Files:**
- Modify: `src/core/main/vice/artifacts.ts`, `src/mcp/init.ts`, `src/mcp/doctor.ts`, `src/mcp/toolchain.ts`, `src/mcp/cli.ts`, `src/mcp/cli-runner.ts`
- Modify tests/fixtures: `src/mcp/init.test.ts`, `src/mcp/init.integration.test.ts`, `src/mcp/doctor.test.ts`, `src/mcp/doctor.integration.test.ts`, `src/mcp/toolchain.test.ts`, `src/mcp/cli.test.ts`, `src/mcp/cli-runner.test.ts`, `src/mcp/sampleProject.test.ts`, `src/mcp/permissionMatrix.test.ts`, `tests/fixtures/v4/artifact-paths.json`, `src/mcp/tools/artifact.test.ts` (and any test expectations surfaced by `rg`)

**Interfaces:**
- `CLIENT_SERVER_NAME = 'commodore-mcp'`; `CONFIG_FILE_NAME = 'commodore-studio.json'` stays unchanged.
- Cache roots: `~/.cache/commodore-mcp`; toolchain cache `<cacheBaseDir>/commodore-mcp/toolchain/<version>`; temporary cache `<cacheBaseDir>/commodore-mcp/tmp`.
- Env vars: `COMMODORE_MCP_TOOLCHAIN`, `COMMODORE_MCP_VICE_PATH`, `COMMODORE_MCP_64TASS_PATH`, `COMMODORE_MCP_PETCAT_PATH`, `COMMODORE_MCP_SAMPLE_REPORT_RUN_ID`.
- Archive name: `commodore-mcp-toolchain-<TOOLCHAIN_VERSION>-<platform>-<arch>.tar.gz`; package identity validation expects `commodore-mcp`.

- [ ] **Step 1: Add failing assertions** in init/doctor/toolchain/cli tests: client config key `commodore-mcp`, cache paths contain `commodore-mcp`, new env names accepted and old `COMMODORE_STUDIO_*` ignored, `commodore-studio.json` still written/read, archive/package names new, GitHub release URL still points to `Commodore-MCP`.
- [ ] **Step 2: Run RED** `npx vitest run src/mcp/init.test.ts src/mcp/doctor.test.ts src/mcp/toolchain.test.ts src/mcp/cli.test.ts src/mcp/cli-runner.test.ts src/mcp/init.integration.test.ts src/mcp/doctor.integration.test.ts`; expected FAIL on old cache/env/client/toolchain identity.
- [ ] **Step 3: Implement** the rename across production code; replace every old `commodore-studio-mcp`, `COMMODORE_STUDIO_*`, old cache path, old archive name, and client key occurrence in those files except the `commodore-studio.json` config filename/constant. Update affected tests/fixture expectations without weakening assertion strength.
- [ ] **Step 4: Verify GREEN** run the targeted command in Step 2, plus `npx vitest run src/mcp/sampleProject.test.ts src/mcp/permissionMatrix.test.ts src/mcp/tools/artifact.test.ts src/mcp/session.test.ts`, then `npm run typecheck && npm run lint`.
- [ ] **Step 5: Commit** `git add -A && git commit -m "refactor: rename standalone cache env and toolchain identity"`

### Task 3: Rename scripts, fixtures, sample runner, and release workflow

**Files:**
- Modify: `examples/sample-game/scripts/run-sample.mjs`, `src/mcp/cli-runner.ts` (if not already completed in Task 2), `src/mcp/sampleProject.test.ts`, `tests/fixtures/v4/cli-client-contract.json`, `.github/workflows/ci.yml` comment, `.github/workflows/release.yml`, and any script/test references surfaced by `rg`
- Keep `examples/sample-game/main.asm` original content except comments only if old MCP branding is present; do not change fixture bytes/hashes unless tests require (check pinned identity expectations).

**Interfaces:**
- Sample run ID env var is `COMMODORE_MCP_SAMPLE_REPORT_RUN_ID`; release workflow builds/uploads `commodore-studio-mcp-*.tgz` only as `commodore-mcp-${version}.tgz`; CLI checks use `commodore-mcp`; `bin/commodore-mcp.cjs`.
- `tests/fixtures/v4/cli-client-contract.json` server name/command uses `commodore-mcp`.

- [ ] **Step 1: Add/update failing assertions** in `src/mcp/sampleProject.test.ts` for `COMMODORE_MCP_SAMPLE_REPORT_RUN_ID` (and old env ignored), and in any fixture consumers for new server/command names; run the affected test to observe RED.
- [ ] **Step 2: Run RED** `npx vitest run src/mcp/sampleProject.test.ts src/mcp/cli-runner.test.ts src/mcp/toolchain.test.ts`; expected FAIL from old env/fixture identity.
- [ ] **Step 3: Implement** update sample runner env, fixture JSON names, release workflow paths/title/commands, and stale CI comment. Run `python3 -c "import yaml; [yaml.safe_load(open(p)) for p in ['.github/workflows/ci.yml','.github/workflows/release.yml']]"` to validate YAML if PyYAML is available.
- [ ] **Step 4: Verify GREEN** `npx vitest run src/mcp/sampleProject.test.ts src/mcp/cli-runner.test.ts src/mcp/toolchain.test.ts src/mcp/toolchain.test.ts` (or full affected list), `npm run typecheck && npm run lint`.
- [ ] **Step 5: Commit** `git add -A && git commit -m "chore: rename standalone scripts fixtures and release workflow"`

### Task 4: Rewrite docs self-contained and add identity guard

**Files:**
- Create: `tests/standaloneIdentity.test.ts`
- Modify: `README.md`, `MANUAL.md`, `docs/verification.md`, `docs/development-workflow.md`, `docs/ROADMAP_V3.md`, `docs/ROADMAP_V4.md`, `docs/migration-v4.md`, all `docs/spikes/*.md` with old identity/monorepo references, `examples/sample-game/README.md`, `src/mcp/docsShowcase.test.ts`, `docs/assets/*` if present, and any remaining tracked-file references from `rg`
- Keep `src/mcp/init.ts` `CONFIG_FILE_NAME = 'commodore-studio.json'` and all user-facing docs that describe `commodore-studio.json` as the project config filename.

**Interfaces:**
- Docs use only `commodore-mcp`/`Commodore MCP` identity, `~/.cache/commodore-mcp`, `COMMODORE_MCP_*`, `commodore-mcp-toolchain-*`, and self-contained standalone repository instructions/links; no monorepo/extractor/generated-from claims or `/home/adminnna/Documents/commodore_studio` paths.
- `tests/standaloneIdentity.test.ts` exports no interfaces; it scans Git-tracked files via `git ls-files -co --exclude-standard`, excludes `docs/superpowers/**` and itself, normalizes allowed `commodore-studio.json` occurrences to a placeholder, then rejects `/commodore[-_]studio/i`, `/Commodore Studio/i`, `/commodore-studio-mcp/i`, `/COMMODORE_STUDIO_/i`, `/commodore-studio-toolchain/i`, and assertions that package name/bin are `commodore-mcp`/`bin/commodore-mcp.cjs`, version `4.0.0`, and README/MANUAL state the standalone `commodore-mcp` identity and still document `commodore-studio.json` where relevant.

- [ ] **Step 1: Write `tests/standaloneIdentity.test.ts`** with the scan and package/metadata assertions above; assert the guard lists no violations (print offending `file:line` in assertion message for diagnosis). Run `npx vitest run tests/standaloneIdentity.test.ts`; expected FAIL listing remaining old identity/monorepo references in docs/fixtures.
- [ ] **Step 2: Rewrite docs** to remove every forbidden old identity/monorepo/generated/sync reference while keeping `commodore-studio.json` project config docs; update README title/version/tool examples, MANUAL title/table/commands/client key/cache, verification/release-asset names (`commodore-mcp`/new toolchain assets), roadmap/development/spike historical framing to standalone repo, sample README CLI/toolchain paths. Update `src/mcp/docsShowcase.test.ts` expected strings for the rewritten README/MANUAL and version 4.0.0/62 tools.
- [ ] **Step 3: Verify GREEN** `npx vitest run tests/standaloneIdentity.test.ts src/mcp/docsShowcase.test.ts src/mcp/server.test.ts src/mcp/cli.test.ts`; expected PASS; also run `npm run typecheck && npm run lint`.
- [ ] **Step 4: Final scan** `git grep -nEi 'commodore[-_]studio|commodore studio|commodore-studio-mcp|COMMODORE_STUDIO_' -- . ':!docs/superpowers/**'` must show only allowed `commodore-studio.json` config filename lines (verify manually; no old package/bin/CLI/env/cache/toolchain/monorepo references).
- [ ] **Step 5: Commit** `git add -A && git commit -m "docs: make commodore-mcp standalone and guard identity"`

### Task 5: Full validation, push, CI green, and new toolchain release assets

**Files:**
- No tracked source edits expected unless validation reveals a defect; fix defects in the owning files/tests and commit separately.
- Outputs/checks only: `/tmp/opencode/commodore-mcp-pack.json`, CI run logs, release assets under `/tmp/opencode/toolchain-v3.9-assets/` (remove after upload).

**Interfaces:**
- Final package/bin `commodore-mcp`/`bin/commodore-mcp.cjs`; pack filename `commodore-mcp-4.0.0.tgz`; public GitHub repository `oj777777/Commodore-MCP` `main` CI green; release `toolchain-v3.9` has both old `commodore-studio-toolchain-3.9-*` assets and new `commodore-mcp-toolchain-3.9-{linux-x64,darwin-arm64}.tar.gz` + `.sha256` assets.

- [ ] **Step 1: Run full standalone verification** `npm run verify`; expected exit 0 with version:check/build/typecheck/lint/test all passing and no skipped required real-VICE tests under local default (integration skips allowed only as existing baseline).
- [ ] **Step 2: Pack and CLI/metadata smoke**:
  `npm pack --dry-run --json --ignore-scripts > /tmp/opencode/commodore-mcp-pack.json`
  Verify JSON contains `filename: "commodore-mcp-4.0.0.tgz"`, `version: "4.0.0"`, required files include `dist/main.js`, `bin/commodore-mcp.cjs`, `MANUAL.md`, `THIRD_PARTY_NOTICES.md`, `VERSION`, `docs/migration-v4.md`, `docs/development-workflow.md`, `docs/verification.md`, `docs/spikes/v4-text-monitor.md`, `docs/spikes/v4-snapshot-fork-risk.md`, `docs/spikes/v4-sprite-sid-risk.md`, `dist/mcp/tools/runFrames.js`, `dist/mcp/tools/snapshotFork.js`, `dist/mcp/tools/memory.js`, `dist/mcp/tools/artifact.js`, `dist/mcp/tools/spriteMux.js`, `dist/mcp/tools/sidCompare.js`, and `examples/sample-game/reports/orbit-scoop-v4-sample/report.html`; no old `commodore-studio-mcp` path.
  `node bin/commodore-mcp.cjs --version` prints `4.0.0`.
- [ ] **Step 3: Confirm monorepo untouched and commit state clean**: `git -C /home/adminnna/Documents/commodore-mcp status --short` empty; `git -C /home/adminnna/Documents/commodore_studio status --short` empty and `git -C /home/adminnna/Documents/commodore_studio rev-parse HEAD` = `27481325803a10042e2a9cec44a21d5a5a8c04f4`.
- [ ] **Step 4: Push `main`** `git push origin main`; get new run id via `gh run list -R oj777777/Commodore-MCP --branch main --limit 1 --json databaseId,headSha,status,conclusion,url`; watch until completed (`gh run watch <id> -R oj777777/Commodore-MCP --exit-status` or poll) and require both `verify (ubuntu-latest)` and `real VICE 3.9 (Linux)` success (nightly skipped expected). If any failure, inspect `gh run view --log-failed`, fix in owning task files, run targeted tests, commit, push again, and re-check.
- [ ] **Step 5: Publish renamed toolchain assets to existing release** (do not create a tag/release and do not delete/overwrite old assets):
  `mkdir -p /tmp/opencode/toolchain-v3.9-assets`
  `gh release download toolchain-v3.9 -R oj777777/Commodore-MCP -D /tmp/opencode/toolchain-v3.9-assets -p 'commodore-studio-toolchain-3.9-*'`
  Inspect existing `.sha256` format and copy/rename only the two archives to `commodore-mcp-toolchain-3.9-linux-x64.tar.gz` and `commodore-mcp-toolchain-3.9-darwin-arm64.tar.gz`; generate matching `.sha256` sidecars with new filenames/content; upload with `gh release upload toolchain-v3.9 -R oj777777/Commodore-MCP /tmp/opencode/toolchain-v3.9-assets/commodore-mcp-toolchain-3.9-*`; verify `gh release view toolchain-v3.9 -R oj777777/Commodore-MCP --json assets --jq '.assets[].name'` lists both old and new archive names plus checksums and downloads `curl -fsIL` for one new asset succeeds (or `gh release download` smoke). Remove `/tmp/opencode/toolchain-v3.9-assets`.
- [ ] **Step 6: Commit any final docs/state if needed and report**; do not create Git tag or run `npm publish`.

## Self-Review

- Spec coverage: Tasks 1–4 cover package/bin/CLI/server/cache/env/client/toolchain identity, scripts/fixtures/workflows, docs cleanup, and identity guard; Task 5 covers full validation, push, CI, and toolchain asset upload.
- Type/interface consistency: all referenced names use `commodore-mcp`, `commodore-mcp-toolchain-*`, `COMMODORE_MCP_*`, and keep only `commodore-studio.json`.
- Review Focus tests: existing config filename in init/doctor tests; env/cache continuity tests in Task 2; pack/bin identity/inventory in Task 5; external client server key in docs/init tests; new toolchain asset names/checksums in Task 2/5.
- No placeholder steps remain; all commands and expected results are explicit.
