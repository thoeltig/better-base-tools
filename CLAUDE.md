# better-base-tools

Claude Code plugin marketplace with two plugins, each an MCP server plus hooks in TypeScript on Node.js: `batch_file_tools` (batched read/edit tools) and `project-intel-tool` (project map with query and scan).

## Glossary
| Term | Meaning | Defined in |
|---|---|---|
| batch (batch_file_tools) | one `batch_read`/`batch_edit` call covering several files and ops | `plugins/batch_file_tools/scripts/src/types.ts` |
| batch file (project-intel) | file written by `scan` holding the content of a group of files for one analyst subagent; unrelated to batch_file_tools | `plugins/project-intel-tool/scripts/lib/sampler.ts` (`writeBatchFiles`) |
| structural fields | size, lines, imports, exports, refs; computed without a model, always current | `plugins/project-intel-tool/scripts/lib/file-map.ts` (`FileRefs`) |
| semantic fields | summary, role, technologies, searchTags; written by a scan | `plugins/project-intel-tool/scripts/types.ts` (`FileSummary`) |
| analysisDelta | size change since the last semantic analysis; marks a summary as stale | `plugins/project-intel-tool/scripts/lib/project-scanner.ts` (`analysisDeltaOf`) |
| sub-knowledge | nested `.knowledge` base of a sub-project, aggregated by `query` | `plugins/project-intel-tool/scripts/lib/project-scanner.ts` (`discoverSubKnowledge`) |
| scan mode | `subagent` (default, batch files for analyst agents) or MCP `sampling` | `plugins/project-intel-tool/scripts/index.ts` (`USE_MCP_SAMPLING`) |
| anchor / nearest anchor | `old` text of a replace op / hint returned when it does not match | `plugins/batch_file_tools/scripts/src/lib/similarity.ts` (`buildNearestAnchor`) |
| read mode | `compact` (whitespace collapsed) or `verbatim` (exact bytes) | `plugins/batch_file_tools/scripts/src/types.ts` (`ReadMode`), `src/lib/transforms.ts` |
| excluded / approved paths | access model of batch_file_tools: excludes block, approved paths pierce excludes | `plugins/batch_file_tools/scripts/src/lib/fs.ts` (`isAccessible`) |

## Map
| Path | What | Read when |
|---|---|---|
| `.claude-plugin/marketplace.json` | marketplace manifest listing both plugins | adding or renaming a plugin |
| `plugins/<plugin>/.claude-plugin/plugin.json`, `.mcp.json`, `hooks/hooks.json` | plugin manifest, MCP server and hook registration | changing how the plugin is loaded |
| `plugins/<plugin>/README.md` | user docs: behaviour, configuration env vars | changing behaviour or config |
| `plugins/<plugin>/CHANGELOG.md` | release history | every user-visible change |
| `plugins/batch_file_tools/scripts/src/` | server source: `tools/` per tool, `lib/` shared logic | changing batch_read/batch_edit |
| `plugins/batch_file_tools/scripts/tests/` | tests and `helpers/expect.ts` | testing batch_file_tools |
| `plugins/project-intel-tool/scripts/` | `index.ts` server, hook entry scripts, `lib/` logic with colocated `*.test.ts` | changing project-intel |
| `eslint.config.mjs`, root `package.json` | lint rules, lint dependencies | changing lint rules |
| `.devcontainer/` | dev container: image, isolation settings, VS Code settings | changing the development environment |
| `plugins/project-intel-tool/agents/` | `explorer` and `project-intel-analyst` agent definitions | changing agent behaviour |

## Commands
Run from the repo root; replace `<plugin>` with `batch_file_tools` or `project-intel-tool`. Prefer the dev container: it runs package code without network or credentials and sees only `plugins/`, `package.json` and `eslint.config.mjs`. Prefix the command with:

`docker compose -p better-base-tools -f .devcontainer/compose.yaml run --rm -T --build dev`

Package code can still change everything in `plugins/`, including `dist` and `hooks` that run on the host: review `git status` and the diff before using them there. On native Linux, create both `plugins/<plugin>/scripts/node_modules` folders first and add `--user "$(id -u):$(id -g)" -e HOME=/tmp` before `dev`.

| Task | Command | Where |
|---|---|---|
| lint | `npm run lint` | container only |
| build | `npm --prefix plugins/<plugin>/scripts run build` | container |
| test | `npm --prefix plugins/<plugin>/scripts test` | container; also on Windows before a release or after changing path code |
| typecheck | `npm --prefix plugins/<plugin>/scripts run typecheck` | container |
| install | `npm --prefix plugins/<plugin>/scripts ci --ignore-scripts` | host only, for Windows tests and live testing; the container installs during its image build |
| add or update a package | `docker run --rm -v "<absolute package folder>:/w" -w /w node:24.22.3-trixie-slim npm install --package-lock-only --ignore-scripts --save-exact <package>@<version>` | host; add `--save-dev` for development packages. The next `--build` installs it, VS Code needs "Rebuild Container". Git Bash needs `MSYS_NO_PATHCONV=1` |
| git | commit, push, tag | host only |

## Workflow
| Before | Invoke | Why |
|---|---|---|
| finding files or connections | tool `query` (project-intel-tool) | ranked map instead of grep + read |
| searching across several files for quotes to edit | agent `project-intel-tool:explorer` | returns verbatim text with line ranges |
| reading or editing files | tools `batch_read` / `batch_edit` | one call for many files |
| live testing a change in the harness | build the plugin, then `/reload-plugins` | hooks and MCP servers run from `scripts/dist`, which is not committed |
| committing a plugin change | Rules: release flow | commit, changelog and version conventions |

## Rules
- Commits: `type(batch-tools|project-intel): Capitalized summary`, one plugin per commit. Release: a final `docs(<scope>): Update changeLog and version to X.Y.Z` bumps `.claude-plugin/plugin.json`, `scripts/package.json`, both version fields at the top of `scripts/package-lock.json`, and the CHANGELOG heading plus compare links. Tags: `BatchFileTools_vX.Y.Z`, `ProjectIntelTools_vX.Y.Z`. The marketplace version is not bumped for plugin releases.
- CHANGELOG: Keep a Changelog; sections in order Added, Changed, Deprecated, Removed, Fixed, Security; entries `- **Lead** — detail` ending with the touched files in parentheses; new entries go under `[Unreleased]`.
- Primary platform is Windows. Path code must handle 8.3 short names, junctions, drive letters, backslashes and CRLF. Platform-only tests skip via `process.platform` (`plugins/batch_file_tools/scripts/tests/auth.test.ts:347`).
- Lint: `npm run lint` must pass. Keep `typescript` at the same 6.x version in the root and both plugin `package.json` files until typescript-eslint supports 7. The root `package.json` must not set `"type": "module"`: `plugins/*/hooks/*.js` are CommonJS.
- Tests use `node:test` with the local `tests/helpers/expect.ts`; no vitest or jest.
- `scripts/.npmrc` disables install scripts and git deps, holds back releases younger than 7 days and enforces `engines` (Node >= 22.24.0). Install with `npm ci`; never relax these settings to make an install pass.
