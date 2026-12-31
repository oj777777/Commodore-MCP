<!-- SPDX-License-Identifier: GPL-3.0-or-later -->

# Development and verification workflow

This document records the verification and review workflow used for the
Commodore MCP v4 work and the lean loop rules that keep changes fast without
weakening quality. It complements `docs/verification.md` (what was measured,
current CI observations and historical evidence) and records the task-20
lean-loop update used while the v4 plan was running. For user-facing upgrade
actions see `docs/migration-v4.md`; for the full tool reference see
`MANUAL.md`.

## Quality invariants

- One implementer owns each task's files; a fresh independent reviewer checks
  the committed range against the specification.
- Every Critical or Important finding is fixed and re-reviewed until the
  reviewer approves. Existing assertions are never weakened or deleted to make
  a change pass; tests may be added or updated for intended contract changes.
- Use TDD for behaviour changes: write the failing behavioural test first, see
  it fail for the right reason, then implement. Capture RED and GREEN evidence
  logs for features or fixes with meaningful behavioural risk.
- No new dependencies unless explicitly planned; source and test files carry
  the `SPDX-License-Identifier: GPL-3.0-or-later` header; `src/main/**` must
  not import MCP, desktop host, UI-layer or bundler modules.
- `REQUIRE_VICE=1 npm run verify` must pass with real VICE 3.9 on Linux. Real
  VICE tests must not silently skip; the CI zero-skip checker verifies required
  real-VICE files through JUnit/JSON reporter output.
- This standalone repository is the source of truth for Commodore MCP. Keep
  source, tests, scripts, workflows and documentation self-contained; do not add
  synchronization or generation steps that depend on another repository.
- Local commits only until the release gate is explicitly approved. Never
  force-push, tag `v4.0.0`, or publish to npm without separate explicit user
  confirmation.

## Lean loop and overlap review

The fast loop keeps feedback targeted while preserving one complete gate:

1. **Implement + targeted checks.** Read the task brief/context and only the
   needed source. Write failing behavioural tests where appropriate, implement
   the change, and run the smallest relevant tests, typecheck, lint and
   formatting checks. Do not run the whole suite repeatedly during iteration.
2. **Commit the reviewed range.** Keep each commit focused on the task's files
   and document any justified extra file.
3. **Start one full gate.** Run `REQUIRE_VICE=1 npm run verify` once at the
   reviewed commit. For long gates, run it detached/backgrounded with metadata
   (commit, clean-tree state, tool versions, UTC start/finish, exit code) and a
   timestamped log plus exit-code file. Never mask failures or overwrite prior
   attempts; preserve stale/failed logs separately.
4. **Review concurrently, statically first.** A fresh reviewer inspects the
   committed diff, contracts, cleanup paths and test quality while the full
   gate runs. Reviewers do not run VICE probes or heavy Vitest concurrently
   with a live full gate; they use lightweight static probes and run focused
   checks only after the gate finishes (or when a finding requires one).
5. **Resolve findings honestly.** Any new commit invalidates the in-flight
   gate; preserve its log as a stale attempt, fix with targeted tests, re-review
   and start a fresh full gate. When the gate exits 0 and no Critical/Important
   findings remain, the reviewer validates the saved metadata/log/exit against
   the checklist below.

Use background shells for genuinely long commands (full gates, standalone
verify, real-VICE suites) and continue only non-overlapping documentation or
static analysis while they run. Do not poll in a tight loop; let completion
notify the loop. Batch independent read-only checks and independent tool calls
in parallel, but never run two editors on the same shared surface (session,
control, conditions, frames, gameplay, replay, profiler, registry, shared
types, manual, packaging allowlists, package files or ledger).

## Gate evidence checklist

A full gate is approved only when its saved log and exit file show:

- metadata `commit` equals the reviewed `HEAD` and no later code commits landed;
- `treeBefore=clean` and `treeAfter=clean` in the metadata footer;
- exact command `REQUIRE_VICE=1 npm run verify`, Node/npm/TypeScript/Vitest
  versions and valid UTC `startedAt`/`finishedAt`;
- the `.exit` file matches the footer `exitCode` and is `0`;
- full Vitest summary counts (files and tests passed/skipped), all verify
  phases ran, real VICE 3.9 evidence is present and zero skipped required
  real-VICE tests;
- zero `FAIL`, zero unhandled rejections/errors and no retry/masking inside the
  log; any earlier failed/stale attempt remains preserved separately.

Known unrelated flakes must be preserved honestly, reproduced with a focused
test, and only then may the unchanged commit be rerun once for a fresh gate.
Task-code failures always take the normal TDD fix + new commit + new gate path.

## Split verification and zero-skip enforcement

`npm run test:split` is an opt-in diagnostic that separates pure unit files
(bounded parallel workers) from real-VICE/mixed/integration files (serial,
`--no-file-parallelism`), then compares JSON reports with
`scripts/compare-vitest-results.mjs`. The default `npm test` remains serial
because the measured wall-time saving (747.448 s serial vs 691.974 s split,
55.474 s / 7.4%) did not meet the adoption threshold; the split harness stays
as an opt-in diagnostic with identity-identical JSON results.

Conditional reporters in `vitest.config.mts` and the standalone template write
JUnit XML when `MCP_JUNIT_OUTPUT` is set and JSON when `MCP_JSON_OUTPUT` is
set. CI runs `node scripts/check-required-tests.mjs --junit
test-results/junit.xml --json test-results/results.json --root .` after the
real-VICE suite. The checker discovers real-VICE test files, requires each to
be present with executed tests, and fails if any required test is skipped; skips
in unrelated non-required files (such as optional network/key tests) are
reported as allowed baseline skips, never hidden. The same checker has a
fixture test proving a deliberately skipped required real-VICE test fails.

## Standalone change rule

Edit files directly in this repository; it is not generated from or
synchronized with another repository. Before committing, run `version:check`,
typecheck, build and lint, real-VICE tests with the zero-skip checker, docs link
tests, `npm pack --dry-run` and the stdio `initialize`/`tools/list --full`
smoke check. Keep `docs/superpowers/**` as archived planning history and do not
use it as runtime or documentation source material.

## Final release boundary

After all tasks, full gates, standalone checks and independent review are green,
create local release commits (`release: Commodore MCP 4.0.0`) only when
authorized by the plan. Pushing/merging `main`, creating/pushing tag `v4.0.0`
and running `npm publish` each require separate explicit user confirmation;
none is performed implicitly by verification. The 4.0.0 release has been
completed from annotated tag `v4.0.0` at `7a8090e`: release workflow run
`53011174215` passed package verification, pinned real-VICE proof,
clean-container smoke, npm publication and GitHub release creation, and
`commodore-mcp@4.0.0` is published on npm (`latest`). Future pushes/merges,
new release tags and npm publishes still require separate explicit
confirmation; manual `workflow_dispatch` runs remain verification-only. See
`docs/verification.md` for the recorded CI, tag/release and npm evidence.
