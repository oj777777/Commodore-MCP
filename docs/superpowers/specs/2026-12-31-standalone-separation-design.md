# Standalone Commodore MCP separation and rename design

Date: 2026-12-31
Status: proposed for review
Repository: `oj777777/Commodore-MCP` (standalone)

## 1. Goal

Make `/home/adminnna/Documents/commodore-mcp` (`oj777777/Commodore-MCP`) the
canonical, independent home of the Commodore MCP server. Remove the
monorepo-generation relationship and rename the MCP product identity from
`commodore-studio*` to `commodore-mcp` / `Commodore MCP`.

Success criteria:

- Commodore-MCP is edited, tested, released, and documented directly in its own
  repository. No build, release, or documentation workflow requires
  `/home/adminnna/Documents/commodore_studio` or its extractor.
- The monorepo MCP code is frozen as legacy and is not modified, synchronized,
  or referenced by standalone project checks.
- The standalone package, binary, CLI, server identity, environment variables,
  client configuration key, cache directories, toolchain archive names, release
  workflow, and active documentation use `commodore-mcp` / `Commodore MCP`.
- `commodore-studio.json` remains the project-config filename so existing
  user projects keep working. It is the only permitted old-format filename.
- Existing repository and Git history are preserved.

## 2. Decisions and scope

Chosen direction: in-place canonical fork in `oj777777/Commodore-MCP`.

- Keep the existing repo, remote, history, and version `4.0.0`.
- Do not edit or remove anything in the `commodore_studio` monorepo.
- No compatibility aliases for old MCP identities:
  - old package/bin/CLI `commodore-studio-mcp` is removed;
  - old `COMMODORE_STUDIO_*` environment variables are removed;
  - old MCP client config key `commodore-studio` is removed;
  - old cache directories (`~/.cache/commodore-studio*`) are not read;
  - old toolchain asset names are not downloaded by new code.
- Keep `commodore-studio.json` project config support unchanged.
- No npm publish and no new Git tag as part of this change.
- Existing GitHub release `toolchain-v3.9` keeps its old assets; new
  `commodore-mcp-toolchain-3.9-*.tar.gz` and matching `.sha256` assets are
  uploaded alongside them after the code change is verified and pushed.

## 3. Rename map

| Area | Before | After |
| --- | --- | --- |
| npm package | `commodore-studio-mcp` | `commodore-mcp` |
| Binary file | `bin/commodore-studio-mcp.cjs` | `bin/commodore-mcp.cjs` |
| Bin key / CLI | `commodore-studio-mcp` | `commodore-mcp` |
| MCP server name | `commodore-studio` | `commodore-mcp` |
| MCP instructions | `... with Commodore Studio.` | `... with Commodore MCP.` |
| Client config key | `commodore-studio` | `commodore-mcp` |
| Cache root | `~/.cache/commodore-studio-mcp` | `~/.cache/commodore-mcp` |
| Toolchain cache | `<cache>/commodore-studio/toolchain/<ver>` | `<cache>/commodore-mcp/toolchain/<ver>` |
| Toolchain archive | `commodore-studio-toolchain-<ver>-<platform>-<arch>.tar.gz` | `commodore-mcp-toolchain-<ver>-<platform>-<arch>.tar.gz` |
| Pack tarball | `commodore-studio-mcp-4.0.0.tgz` | `commodore-mcp-4.0.0.tgz` |
| Toolchain env vars | `COMMODORE_STUDIO_TOOLCHAIN`, `COMMODORE_STUDIO_VICE_PATH`, `COMMODORE_STUDIO_64TASS_PATH`, `COMMODORE_STUDIO_PETCAT_PATH` | `COMMODORE_MCP_TOOLCHAIN`, `COMMODORE_MCP_VICE_PATH`, `COMMODORE_MCP_64TASS_PATH`, `COMMODORE_MCP_PETCAT_PATH` |
| Sample run-id env | `COMMODORE_STUDIO_SAMPLE_REPORT_RUN_ID` | `COMMODORE_MCP_SAMPLE_REPORT_RUN_ID` |
| Project config | `commodore-studio.json` | unchanged (`commodore-studio.json`) |

All occurrences are found through the repo, not just the current known list.
The implementation must include an identity-guard test that fails on any
remaining MCP identity reference using the old names, while explicitly allowing
the project-config filename and its necessary code constants.

## 4. Code changes

1. **Package and bin**: update `package.json` (`name`, `bin`), rename the bin
   file with Git, update `package-lock.json` root name/bin, and update
   `scripts/lint-mcp.mjs`, `scripts/sync-version.mjs`, release checks, and all
   tests that assert package/bin/pack names. Keep version `4.0.0`.
2. **Server identity**: in `src/mcp/server.ts`, use `SERVER_NAME =
   'commodore-mcp'` and update instructions text. Update server initialization,
   CLI/stdio tests, snapshots/fixtures, and client contract fixtures.
3. **Client/config generation**: in `src/mcp/init.ts` and
   `src/mcp/doctor.ts`, rename `CLIENT_SERVER_NAME` to `commodore-mcp`, generated
   MCP client entries, suggested commands, help text, and temp/cache paths.
   Keep `CONFIG_FILE_NAME = 'commodore-studio.json'` and all existing config
   reading/writing behavior.
4. **Environment and caches**: rename all `COMMODORE_STUDIO_*` reads/writes and
   docs to `COMMODORE_MCP_*`; rename cache roots in
   `src/core/main/vice/artifacts.ts`, `src/mcp/init.ts`, `src/mcp/doctor.ts`,
   and `src/mcp/toolchain.ts` to `~/.cache/commodore-mcp` (with toolchain under
   `commodore-mcp/toolchain/<version>`). Update `src/mcp/cli.ts` help text and
   `src/mcp/main.ts` entry comments.
5. **Toolchain download/release metadata**: change archive basename and URLs in
   `src/mcp/toolchain.ts`, `src/mcp/doctor.ts`, release workflow steps, and
   verification tests to `commodore-mcp-toolchain-...`. Keep the GitHub owner
   and repo URL (`oj777777/Commodore-MCP`). Update release workflow required
   files, pack assertions, release title/CLI smoke strings, and tag/version
   checks accordingly. Do not create a new tag or publish npm.
6. **Sample project and fixtures**: update sample README commands, cache/toolchain
   references, sample-run env var in `examples/sample-game/scripts/run-sample.mjs`
   and CI workflows, and fixtures such as `tests/fixtures/v4/artifact-paths.json`
   and `cli-client-contract.json`.
7. **Standalone docs**: rewrite README, MANUAL, verification, development
   workflow, roadmaps, spikes, and sample docs so the standalone repo is
   self-contained:
   - remove all monorepo paths, extractor/sync instructions, "generated from"
     statements, and monorepo commit tables;
   - use `Commodore MCP` branding and `commodore-mcp` commands/package/client
     keys/cache paths;
   - retain historical roadmap requirements and migration descriptions, but
     frame them as standalone project history;
   - retain `commodore-studio.json` config references as the project format.
8. **Monorepo freeze**: make no changes in `/home/adminnna/Documents/commodore_studio`
   and do not synchronize monorepo files into standalone.

## 5. Identity guard and tests

- Add a focused standalone test (for example
  `tests/standaloneIdentity.test.ts`) that scans tracked source, docs, scripts,
  workflows, package metadata, and fixtures for forbidden old MCP identifiers:
  `commodore-studio-mcp`, `COMMODORE_STUDIO_`, `commodore_studio`,
  `"commodore-studio"` client key/server identity, and old cache/toolchain
  archive names. Permit `commodore-studio.json`, explicitly allowlisted config
  constants, and binary-lockfile structural fields only if justified.
- Update existing unit/integration/CLI/doctor/init/toolchain/artifacts/docs/
  packaging tests for the new names and behavior. Do not weaken assertions;
  strengthen checks to pin the new identity and old-name absence.
- Run:
  - `npm run typecheck`
  - `npm run lint`
  - `npx vitest run` (full suite, real-VICE gated where required)
  - `npm run version:check`
  - `npm run build`
  - `npm pack --dry-run --json --ignore-scripts` and verify
    `commodore-mcp-4.0.0.tgz` plus required files
  - CLI/server smoke: `bin/commodore-mcp.cjs --version`, `init`/`doctor` fixture
    checks, stdio initialize shows `serverInfo.name === "commodore-mcp"` and
    version `4.0.0`
  - docs link/reference checks
- After push, confirm public GitHub Actions CI is green.

## 6. Release assets and validation

After implementation, tests, commit, push, and green CI:

- Download the existing `toolchain-v3.9` Linux x64 and darwin arm64 archives
  from the current release (or rebuild identical archives if needed).
- Upload new assets named `commodore-mcp-toolchain-3.9-linux-x64.tar.gz`,
  `commodore-mcp-toolchain-3.9-linux-x64.tar.gz.sha256`,
  `commodore-mcp-toolchain-3.9-darwin-arm64.tar.gz`, and
  `commodore-mcp-toolchain-3.9-darwin-arm64.tar.gz.sha256` to
  `toolchain-v3.9`.
- Regenerate `.sha256` files so each contains the new archive filename; leave
  old `commodore-studio-toolchain-*` assets untouched.
- Verify `toolchain.ts` download URLs and `doctor` remediation text match the new
  assets.

Acceptance criteria:

- Standalone repo has no remaining MCP identity references to
  `commodore-studio*` other than `commodore-studio.json` compatibility and any
  explicitly documented historical note if preserved.
- Monorepo tree remains untouched; no sync step is needed to build/test/release
  standalone.
- All standalone tests, docs checks, pack dry-run, CLI/server smoke, and GitHub
  Actions CI pass.
- Both new toolchain asset names exist on `toolchain-v3.9` with matching
  checksums, and old assets remain present.
- No npm publish, no new tag, no commits/pushes to the monorepo.
