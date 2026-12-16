<!-- SPDX-License-Identifier: GPL-3.0-or-later -->

# Verification and CI notes (commodore-mcp 3.0.0)

This document records the real-VICE verification actually performed for the
3.0.0 surface, the published standalone CI result and the GitHub Actions
coverage that is defined for it.

## Published state and remote verification

- The standalone `commodore-mcp` repository is published at
  <https://github.com/oj777777/Commodore-MCP>. Version 3.0.0 is pushed on
  `main` at commit `bbf5d7b` (the v3 feature work is `e9ce192..a070063`, the
  docs/plan completion commit is `8231f61`, and the Windows-portability/docs
  follow-up commit is pushed after them).
- The standalone push CI run for `bbf5d7b` is
  [GitHub Actions run 49843503736](https://github.com/oj777777/Commodore-MCP/actions/runs/49843503736),
  and both jobs passed:
  - `verify (ubuntu-latest)` — 38 passed / 4 skipped test files (42 files),
    945 passed / 16 skipped tests (961).
  - `real VICE 3.9 (Linux)` — pinned VICE 3.9 and 64tass 1.60.3243 sources were
    built from the SHA-256-verified archives below; 42/42 test files and 961
    tests passed; the sample scenario/report workflow succeeded; and the
    [`real-vice-results` artifact](https://github.com/oj777777/Commodore-MCP/actions/runs/49843503736/artifacts/17022430322)
    (artifact ID 17022430322, 48,936 bytes) uploaded JUnit XML, sample
    `summary.json`, `report.html`, `report.json` and screenshots. Only a
    non-fatal Node 20 actions deprecation annotation was reported.
- The npm package is **still unpublished**; the badge remains
  `unpublished`, and no `npx` command is claimed.
- The monorepo Windows-portability and docs follow-up is verified by the push
  workflow matrix in this repository
  (<https://github.com/oj777777/commodore_studio/actions/workflows/ci.yml>);
  see the workflow runs for the uploaded commit rather than a hard-coded run
  URL here. The full monorepo matrix (Ubuntu/Windows/macOS) runs on that push.

## Local pre-release environment

| Component | Value                                                 |
| --------- | ----------------------------------------------------- |
| OS / host | Ubuntu Linux x64 (Ubuntu 26.04.1 LTS)                 |
| Node.js   | v22.23.4 (`>=22.22.2`)                                |
| npm       | 10.9.9                                                |
| VICE      | `x64sc (VICE 3.9)` (3.9.0.0), system `/usr/bin/x64sc` |
| 64tass    | Turbo Assembler Macro V1.60.3243                      |
| Test gate | `REQUIRE_VICE=1 npm run verify` (real VICE required)  |

## Local gate results

| Gate                                                                 | Result                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Monorepo `REQUIRE_VICE=1 npm run verify`                             | Full sequential local run at `a070063`/`af03853` passed: `version:check` (3.0.0), typecheck node+web, ESLint, and the full sequential Vitest suite — 205 files passed / 1 skipped (206), 4025 tests passed / 11 skipped (4036). After the `MCP_VERSION` rename, Windows-path fixes, headless-CI audio/joystick fixes and docs updates, focused tests (including clean-environment audio, SID analyzer and joystick integrations) were rerun locally and the full monorepo suite/CI matrix is verified by the follow-up push workflow runs. |
| Standalone `REQUIRE_VICE=1 npm run verify` (after extraction parity) | `version:check`, `typecheck`, `tsc` build, dependency-free standalone `lint` (`scripts/lint-mcp.mjs`, including built `dist/`) and full Vitest suite passed: 42 files passed, 961 tests passed. One historical intermediate run hit the previously documented `palNtsc.integration.test.ts` same-PC memory flake (`expected 04 got f4`); isolated reruns and clean full reruns passed. After the follow-up sync, the full standalone gate was rerun green with the same 42 files / 961 tests.                                              |
| Monorepo extraction parity                                           | `npm run parity:mcp` passed with 0 differences against the standalone checkout synced on top of pushed commit `bbf5d7b` (`docs/ROADMAP_V3.md` is tracked in the standalone repo and excluded from parity as documented).                                                                                                                                                                                                                                                                                                                   |
| Sample workflow on real VICE                                         | `gameplay_test` 12/12 steps (97 frames), `input_replay verify` 1 checkpoint / 0 mismatches / 92 frames, `visual_regression compare` 0/64000 changed pixels, `performance_regression compare` 0 regressions, `test_report finish` 4 results (3 pass, 0 fail, 1 warn from documented performance warnings).                                                                                                                                                                                                                                  |
| Packaging                                                            | Standalone `npm pack --dry-run` includes `dist`, executable `bin`, `MANUAL.md`, `THIRD_PARTY_NOTICES.md`, `VERSION`, `docs/assets/`, and `examples/sample-game/`; package version is 3.0.0.                                                                                                                                                                                                                                                                                                                                                |
| Protocol smoke                                                       | Standalone stdio probe `initialize` reports `serverInfo.version: 3.0.0` and `tools/list` returns exactly 55 tools.                                                                                                                                                                                                                                                                                                                                                                                                                         |

The complete real-VICE sample scenario/report proof is checked in under
`examples/sample-game/reports/` (see `examples/sample-game/README.md`). To
reproduce the local gates, run `REQUIRE_VICE=1 npm run verify` in the monorepo
and the extracted standalone checkout, run
`node examples/sample-game/scripts/run-sample.mjs --server dist/main.js --out <dir>`
against a built server with VICE 3.9 and 64tass, run `npm pack --dry-run`, and
probe the stdio `initialize`/`tools/list` surface as described above. The final
whole-branch review on `e9ce192..af03853` was completed and approved after
fix commit `a070063`; the local full-suite counts above remain truthful for
those final code commits (`a070063` and `af03853`) and the plan-completion
commit `8231f61`.

The npm registry query `https://registry.npmjs.org/commodore-studio-mcp`
returned HTTP 404 (`{"error":"Not found"}`) on 2026-12-16, so the unscoped name
is currently unclaimed; publication still requires the tag-driven release
workflow with an `NPM_TOKEN` credential. If the name becomes unavailable at
publish time, use a scoped fallback and update the README install command,
badge and release workflow together.

## Windows portability ruling

- All text files are normalized to LF in Git via `.gitattributes`
  (`* text=auto eol=lf`) so Windows checkouts match the POSIX lint/test and
  generated-artifact expectations; binary assets are explicitly marked binary
  and are not rewritten.
- The monorepo canonical MCP version file is `src/mcp/MCP_VERSION` rather than
  `src/mcp/VERSION`: `src/mcp/VERSION` and `src/mcp/version.ts` collide on
  case-insensitive Windows filesystems and in Vite/Rolldown module resolution.
  The standalone package still emits root `VERSION` and generated
  `src/mcp/version.ts`. `tests/version-sync.test.ts` includes a regression test
  asserting no case-only colliding path exists under `src/mcp`.
- Artifact path assertions accept either `/` or `\` separators, and POSIX
  mode-bit assertions are skipped on Windows without weakening Linux/macOS
  coverage.

## Headless Linux/CI reliability rulings

- Headless VICE sessions default to `-sounddev dummy` unless an explicit sound
  device is requested (WAV recording still passes `-sounddev wav`). On runners
  without a PulseAudio/ALSA server, VICE's default sound initialization failed
  and snapshots recorded `Sound=0`; restoring such a snapshot disabled the SID
  engine and produced an empty WAV `data` chunk. Tests reproduced the failure
  in a clean environment without `XDG_RUNTIME_DIR` and passed after the
  headless default.
- `ViceSession.setPc` uses the binary-monitor `REGISTERS_SET` (`0x32`) command
  instead of a text-monitor `r pc=` command, avoiding cross-monitor
  open/close races after a binary reset (seen as a rare text-monitor timeout or
  an unattributed stopped event).
- Checkpoint waits (`waitForStop` with `requireCheckpoint`) ignore unattributed
  monitor-open stopped events, and gameplay cleanup freezes an expired cleanup
  deadline so a late profile start after a wall timeout cannot start a new
  `profileOff` call.

## CI workflow (`ci.yml`)

The standalone package's generated `ci.yml` has two Linux-relevant jobs:

- **`verify`** — fast unit matrix. Branch pushes run `ubuntu-latest`; manual
  dispatches and `v*` tags also run `windows-latest` and `macos-latest`. It runs
  `npm ci` and `npm run verify` (which includes `version:check`, `typecheck`,
  dependency-free `lint`, build and Vitest) with no network-requiring unit tests
  (real-VICE tests skip when VICE is absent).
- **`real-vice`** — Linux only (`ubuntu-latest`), timeout 90 minutes. It builds
  VICE 3.9 and 64tass 1.60.3243 from source archives whose SHA-256 digests are
  pinned in the workflow:

  - VICE 3.9 source: `40202b63455e26b87ecc63eb5a52322c6fa3f57cab12acf0c227cf9f4daec370`
    (`https://sourceforge.net/projects/vice-emu/files/releases/vice-3.9.tar.gz/download`)
  - 64tass 1.60.3243 source: `9d83be3d23a2c55e085b7c7a7856c2f96080447ea120a6a8c21a217ed76427f0`
    (`https://sourceforge.net/projects/tass64/files/source/64tass-1.60.3243-src.zip/download`)

  These are the exact verified digests from `scripts/vendor/manifest.mjs` in
  the upstream monorepo (no digest was invented). The job verifies each archive
  with `sha256sum -c -` before building, copies VICE ROM data for headless
  tests, runs `REQUIRE_VICE=1 npm run verify` with `MCP_JUNIT_OUTPUT` producing
  `test-results/junit.xml`, runs
  `node examples/sample-game/scripts/run-sample.mjs --server dist/main.js --out test-results/sample`,
  and uploads `test-results/` (JUnit XML, sample `summary.json`, `report.html`,
  `report.json`, `assets/` screenshots) with `actions/upload-artifact@v4`.
  The green run `49843503736` above is the live result of this workflow.

### Pinned Linux toolchain ruling

No offline-verified prebuilt Linux VICE binary/archive checksum is checked into
the repository; `toolchain install` verifies the `.sha256` published beside its
release asset at download time instead. Therefore the real-VICE CI job
honestly pins and builds the VICE 3.9 and 64tass source archives using the
verified SHA-256 digests above rather than inventing a binary checksum. This
trades CI minutes for reproducible, checksum-verified tooling. macOS/Windows
real-VICE jobs are not claimed because prebuilt real-VICE archives for those
platforms are not published/verified in this repository.

## Release workflow (`release.yml`)

The generated release workflow is tag-driven (`v*`):

1. `verify` checks that the pushed tag equals `v<VERSION>` and matches
   `package.json`, runs `npm run version:check`, `npm run typecheck`,
   `npm run build`, `npm run lint`, `npm test` and `npm pack --dry-run --json`
   (asserting the tarball name/version and that required files are present),
   then packs and uploads the tarball artifact. The standalone package
   intentionally keeps only TypeScript/Vitest dev dependencies; its
   `npm run lint` runs `scripts/lint-mcp.mjs`, a dependency-free static checker
   for JavaScript syntax (bin, scripts and sample scripts), SPDX headers on
   source/scripts/snapshots, forbidden desktop/host references in source,
   scripts, sample scripts and built output, and package/VERSION/tool-count
   consistency. This is
   a lightweight generated-package gate; the upstream monorepo still enforces
   ESLint in its own CI and release checks.
2. `publish-npm` runs only after `verify` succeeds, requires a
   `startsWith(github.ref, 'refs/tags/v')` valid tag event, requests
   `id-token: write`, refuses to proceed when `secrets.NPM_TOKEN` is empty, and
   publishes the tarball with `npm publish --provenance --access public`.
   Unit tests never publish.
3. `github-release` creates the GitHub release with `gh release create` only
   after `publish-npm` succeeds, verifying the tag again.
4. `clean-container-smoke` installs the packed tarball in a clean
   `node:22-bookworm` container, runs `commodore-studio-mcp --version`,
   `init . --yes --toolchain download`, `doctor --project /tmp/demo --smoke`,
   and the sample workflow script. The npm package is not published yet, so
   installation until publish is from a checkout or `npm pack` tarball.

## npm name and publication

`commodore-studio-mcp` is not published from this checkout. Publishing requires
explicit release tags and npm credentials as guarded in `release.yml`; no `npx`
command is documented before publication. If the unscoped name is unavailable
at publish time, use a scoped package name and update the README install command
and workflow together.
