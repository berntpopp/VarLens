# AGENTS.md

Canonical agent contract for VarLens. Any coding agent (Codex, Claude Code, Cursor, Copilot, OpenCode, Zed, Factory, …) should read this file before doing any work. `CLAUDE.md` imports this file and only adds Claude-specific notes on top.

Keep this file lean. If an instruction belongs to only one agent, put it in that agent's own file.

## Project Overview

VarLens is an Electron desktop app for **offline genetic variant analysis**. It imports annotated variant data (JSON or VCF), stores it in a local SQLite database, and provides filtering, cohort analysis, ACMG classification, HPO matching, and export. The app is distributed as signed installers for Windows, macOS (Apple Silicon), and Linux.

The target user is a clinical geneticist or researcher working with case-level variant data. **There is no backend service** — all data stays on the user's machine.

## Tech Stack

| Layer         | Choice                                                              |
| ------------- | ------------------------------------------------------------------- |
| Runtime       | Electron 43 (main + preload + renderer)                             |
| Renderer      | Vue 3.5 + Vuetify 4 + Pinia 4 + Vue Router                          |
| Build         | electron-vite 6 + Vite 7                                            |
| Language      | TypeScript 6, strict mode                                           |
| Database      | `better-sqlite3-multiple-ciphers` (encrypted SQLite, synchronous)   |
| Query builder | Kysely (used for types — not as a dialect abstraction)              |
| Tests         | Vitest (unit/integration, happy-dom) + Playwright `_electron` (E2E) |
| Docs site     | VitePress (`docs/`)                                                 |
| CI/CD         | GitHub Actions on Windows / Ubuntu / macOS runners                  |

Node version is pinned by `.nvmrc` — match it before running anything (`24.15.0` at time of writing). npm ≥ 11 is required.

## Repository Layout

```
src/
  main/          Electron main process (IPC handlers, database, import/export workers)
  preload/       contextBridge API (typed, domain-organized under preload/domains/)
  renderer/      Vue 3 SPA (composables, stores, views, components)
  shared/        Cross-process types, IPC domain contracts, filters, SQL templates
tests/
  e2e/           Playwright Electron tests (startup smoke, perf, workflows)
  ...            Vitest unit/integration tests mirror src/ layout
.planning/       Specs, plans, code reviews, artifacts, research notes — NOT user docs
docs/            VitePress user-facing documentation (what ships to users)
scripts/         Build helpers, gene reference builder, perf comparison
.github/         CI (build.yml, release.yml) + PR/issue templates
Makefile         Canonical command surface — mirrored by GitHub Actions workflows
```

## Setup

```bash
npm ci                 # install deps; postinstall rebuilds native module for Electron
make hooks-install     # install fail-closed pre-push hook for this worktree
make tools-setup       # verified local actionlint, ShellCheck, Gitleaks, Trivy
make dev               # rebuild for Electron + start electron-vite dev server
```

On Windows, `@electron/rebuild` requires **Visual Studio Build Tools** with the "Desktop development with C++" workload. GitHub Actions `windows-latest` has this pre-installed.

## Critical Gotcha: Native-Module Dual-Rebuild

`better-sqlite3-multiple-ciphers` is a native Node.js addon that must be compiled against the **Node ABI of whoever is loading it**. Electron's Node ABI differs from system Node's. Tests run under system Node; the app runs under Electron. The rebuild has to match.

The canonical sequence:

```bash
npm ci                    # postinstall rebuilds for Electron
make rebuild-node         # rebuild for Node before running Vitest
make test                 # Vitest against Node-ABI binary
make rebuild              # rebuild for Electron before packaging or running the app
make dist                 # package
```

**If tests fail with `ERR_MODULE_NOT_FOUND` on `out/main/db-worker.js`** or native-load errors, the binary is built for the wrong ABI. Run `make rebuild-node` (for tests) or `make rebuild` (for the app) and retry.

Do **not** use `electron-builder install-app-deps` — it has been broken for Electron 20+. `postinstall` uses `@electron/rebuild` directly. `electron-builder`'s `npmRebuild: false` is intentional.

Since 2026-08, `rebuild:node` / `rebuild:electron` restore from an ABI-keyed cache at
`.cache/native/<platform>-<arch>-<abi>/` instead of recompiling. The first compile per ABI still
costs ~20-35 s (measured: 34.56 s cold on this host); subsequent switches are a file copy
(measured: 0.09 s warm, down from a 33.33 s uncached baseline — see
`.planning/artifacts/perf/build/compare-pre-phase1-to-post-phase1.md`). An entry is reused until the
module version, Electron version or ABI changes; other lockfile changes do not recompile it.
`@electron/rebuild` is
deliberately **not** passed `-f`, because `-f` disables both its skip logic and its cache.
Correctness is enforced automatically by the ABI verification built into
`scripts/native/rebuild-native.mjs` itself — every restore and every compile is checked against
the binary that actually ends up on disk, never trusted from a manifest. `node
scripts/native/assert-native-abi.mjs <node|electron>` is a separate, required CI step: it runs
after every install that builds the native module, across six CI jobs in four workflows —
`build.yml`'s `checks` and `package` jobs, `docs.yml`'s screenshot job, and
`.github/actions/setup-web-ci/action.yml` (shared by `build.yml`'s `web-ci` job, `web-ci.yml`,
and `publish-web.yml`) — asserting `node` for test/web jobs and `electron` for packaging and
the docs screenshot job (`docs.yml`'s `deploy` job is the deliberate exception — its
`npm ci --ignore-scripts` skips the native rebuild, so there is no binary to assert against).
It exists alongside `rebuild-native.mjs`'s internal check because it fails loud on "undetermined",
where `rebuild-native.mjs` deliberately does not.

Upstream publishes no prebuild for Electron 43's ABI 148 (published range 121-146), which is why
this compile exists at all. **When bumping Electron, check whether the new ABI has a published
prebuild** — Electron 42 (ABI 146) had one; 43 does not, and that bump alone moved `build.yml`
from ~10 min to 14.1 min.

Two things that will bite the next person who touches this:

- **A bare `require('better-sqlite3-multiple-ciphers')` is not a valid ABI check.** The addon
  loads lazily (`lib/database.js:48`: `addon = DEFAULT_ADDON || (DEFAULT_ADDON = require('bindings')(...))`),
  so importing the package succeeds even against a wrong-ABI binary. You must construct a
  `Database` to force the `dlopen`:

  ```bash
  node -e "const D=require('better-sqlite3-multiple-ciphers'); const d=new D(':memory:'); d.exec('select 1'); console.log('ok')"
  ```

  A liveness check that needs to run before the module is safely requireable (e.g. inside the
  rebuild script itself) must `dlopen` the `.node` file directly instead.

- **The `.forge-meta` clear-and-retry logic in `scripts/native/rebuild-native.mjs` keys off an
  undocumented internal of `@electron/rebuild@4.2.0`** (`module-rebuilder.js`'s `metaPath`,
  currently `<modulePath>/build/<buildType>/.forge-meta`) that lets `@electron/rebuild` silently
  skip a rebuild it thinks it already did. This internal may move on a future `@electron/rebuild`
  bump — re-verify the retry logic still finds the right path when upgrading that dependency.

## Canonical Commands

The **Makefile is the source of truth**. GitHub Actions workflows mirror it target-for-target. When in doubt, run the `make` target, not the underlying npm script.

| Command                                                             | Purpose                                                                                       |
| ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `make dev`                                                          | Rebuild for Electron, start hot-reload dev server                                             |
| `make lint` / `make lint-check`                                     | ESLint with / without auto-fix                                                                |
| `make format` / `make format-check`                                 | Prettier with / without write                                                                 |
| `make typecheck`                                                    | `vue-tsc` (renderer), then `tsc` (node, tests, web), serialized to bound peak memory          |
| `make test`                                                         | Rebuild for Node, then run Vitest once                                                        |
| `make test-watch` / `make test-coverage`                            | Vitest watch / with coverage                                                                  |
| `make agent-check`                                                  | Check LLM-sustainable source size and context guardrails                                      |
| `make build`                                                        | `electron-vite build` into `out/`                                                             |
| `make dist` / `make dist-linux` / `make dist-mac` / `make dist-win` | Build + package                                                                               |
| `make ci`                                                           | Local minimum: lint-check + format-check + typecheck + rebuild-node + test                    |
| `make quick`                                                        | Optional cached edit feedback; insufficient for push                                          |
| `make preflight` / `make preflight-full`                            | All applicable / all supported local gates against freshly fetched base                       |
| `make workflows` / `make hooks-install` / `make tools-setup`        | Workflow/shell checks, worktree hook setup, verified validation tools                         |
| `make ci-full` / `make ci-actions`                                  | Compatibility aliases for `make preflight-full`                                               |
| `make ci-startup-smoke`                                             | Playwright Electron startup smoke under xvfb (Linux)                                          |
| `make core-flow-gates`                                              | Import, filter, export, ACMG and delete against the built Electron app (see Testing)          |
| `make ui-gates` / `make perf-interaction-gates`                     | axe + Lighthouse budgets on the web build / Electron table CLS-INP-query gates (see Testing)  |
| `make docs-dev` / `make docs`                                       | VitePress user docs                                                                           |
| `VARLENS_WEB=1 make ...`                                            | Mode toggle: extends `dev` / `test` / `ci` to include the web layer (see "Mode toggle" below) |

**Before claiming work is done, run `make ci` at minimum.** This target intentionally serializes the heavyweight gates to keep local peak memory bounded. For anything touching Electron lifecycle, IPC, workers, or packaging, run `make preflight-full`.

**Before pushing or marking a PR ready, commit the intended changes and run `make preflight`.**
Use `make preflight-full PREFLIGHT_ARGS=--clean-install` for dependency/build-system changes.
The pre-push hook validates every outgoing ref against the actual clean HEAD; a different ref
needs its own checked-out worktree. Branch deletions require no build. Never use `--no-verify`,
`[skip ci]`, or missing tools/databases to bypass selected gates. Keep work in draft PRs while
iterating, then batch a verified push before ready-for-review.

Preflight serializes heavyweight work and Node/Electron ABI consumers, installs dependencies
once when their validated contents change, creates disposable PostgreSQL/container resources,
and packages with `--publish never`. It does not source developer environment files; Vite's
auto-loaded `.env`, `.env.local`, and production env files must be moved aside. Hooks install
only for the current worktree (`extensions.worktreeConfig`); existing unrelated hooks/config
cause an actionable refusal. Re-run `make hooks-install` in each worktree you use.
On hosts that require the existing Electron test sandbox opt-out, explicitly pass
`PREFLIGHT_ARGS=--electron-no-sandbox` or set `git config --worktree varlens.ciNoSandbox true`
after hook setup. This option is confined to test launches and bound into the receipt.

The gate's own large scratch data (Trivy database and image export, builder configuration) lives
under `~/.cache/varlens-ci/scratch/`, not `os.tmpdir()`: `/tmp` is often tmpfs, whose pages count
against a `systemd-run -p MemoryMax=…` scope. Override with an absolute `VARLENS_CI_SCRATCH_DIR`.
Stage children still use the ambient `TMPDIR`. Vitest's transform copies live per worktree in
`node_modules/.vite-temp/vitest/` (`scripts/vitest/transform-temp.mjs`); test code keeps the host
temporary directory.

Pass receipts live under the worktree Git directory and bind clean commit/tree, merge-base,
gate policy, tools, installed dependencies, and output bytes. Ignored source/build-input files
(including local Git excludes) also block readiness; known generated fixture bytes are bound
into the receipt. Each push fetches the base and
refreshes outgoing-history secret scans and current container advisories. Receipts are local
conveniences, not attestations. Report the exact command and outcome, including reused work
and unavailable checks; other-OS packages, the hosted merge result, signing, and publication
provenance still require hosted evidence. Detailed policy: `.planning/specs/2026-10-06-local-first-ci-build-optimization.md`.

### Mode toggle: desktop (default) / web (opt-in)

`VARLENS_WEB=1` extends `make dev`, `make test`, and `make ci` to include the web layer. Default is desktop. Direct targets (`make web-gate-static`, etc.) still work for web-only invocations.

```
make test                    # desktop suite (main + renderer + refactor-checkpoint)
VARLENS_WEB=1 make test      # adds web-gate static + integration

make ci                      # desktop CI gate
VARLENS_WEB=1 make ci        # desktop + web

make dev                     # Electron dev server
VARLENS_WEB=1 make dev       # local Postgres-backed web server at http://localhost:8787/
make web-dev                 # same web server target without setting VARLENS_WEB
```

This matches the desktop-default, web-opt-in model. A desktop-only contributor never needs to set the var; a web-track contributor sets it once per shell.

## Testing

- **Unit / integration**: Vitest. Files live next to source (e.g. `src/main/foo.ts` → `tests/main/foo.test.ts`). Happy-dom is the renderer environment. `make test` runs `make rebuild-node` automatically; run `make rebuild-node` first if invoking `npx vitest` directly.
- **E2E**: Playwright's native Electron support (`_electron.launch`) against the built `out/main/index.js`. See `tests/e2e/helpers/electron-app.ts` for the shared launcher (isolated `userData`, perf-mode hooks, failure capture). `make build` first. Specs start the app through `launchSeededApp` (`helpers/seeded-app.ts`), never `electron.launch`, so none touches a developer's own profile; `tests/scripts/e2e-specs.test.ts` enforces it.
- **Core flow gate** (`make core-flow-gates`, needs `make rebuild build`; CI: Linux package job): `tests/e2e/core-flows.e2e.ts` runs VCF import, gene filter, export, ACMG classification and case deletion. Other specs are run by hand.
- **Test types**: `npm run typecheck:tests` (part of `make typecheck`) checks `tests/main` and `tests/shared` against the error counts in `scripts/typecheck-tests-baseline.json`. New errors fail, and so does slack: after fixing some, run `node scripts/typecheck-tests.mjs --update`.
- **Startup smoke**: `tests/e2e/startup-smoke.e2e.ts` asserts `app-ready`, `window-created`, `renderer-interactive` perf milestones. It is a first-class CI gate on Linux via `xvfb-run`. Treat failures as release blockers.
- **Perf**: `tests/e2e/renderer-perf-phase1.e2e.ts` + `scripts/perf/compare-phase1.mjs` produce reproducible frozen-fixture comparisons under `.planning/artifacts/perf/phase1/`. Any renderer-perf claim must come with a before/after comparison from this harness.
- **Interaction gates** (`make perf-interaction-gates`, needs `make rebuild build`; CI: Linux package job): the `interaction quality gates` block of the perf E2E asserts, per case/cohort table interaction, CLS ≤ 0.02 (CWV and incl. input-adjacent shifts) and INP < 200 ms (median of 3 rounds), one visible-page query per sort (adjacent-page prefetch allowed) and no stale render under a delayed first response. The harness creates its DB and picks the fixture through stubbed main-process dialogs, because import/DB paths must be dialog-enrolled.
- **UI gates** (`make ui-gates-build ui-gates`, or `ui-gates-axe` / `ui-gates-lighthouse`; CI: `web-ci` jobs): Playwright boots `out/web/server.cjs` on `UI_GATES_PORT` (default 8870) against a throwaway `ui_gates_*` Postgres schema with seeded synthetic cases, then runs axe (WCAG 2.2 A/AA, 0 serious/critical) on login, home, case table, details panel and cohort in light and dark theme, and a Lighthouse user flow with desktop budgets (Performance ≥ 0.95, A11y/BP = 1, CLS ≤ 0.02 per navigation and interaction; median of `UI_GATES_LH_RUNS`, default 3). Mobile is recorded only. Reports land in `test-results/ui-gates/`. Known defects owned by an open follow-up live in `tests/ui-gates/support/known-failures.ts` (and `KNOWN_INTERACTION_FAILURES` in the perf E2E) as expected failures that turn red once fixed — never add a new regression there, and never relax a budget.
- **WGS perf benchmarks**: Phase 9 introduced gated WGS import benchmarks for both backends. They are opt-in (`VARLENS_RUN_WGS_PERF=1`) and never run in CI.

  ```bash
  scripts/postgres/download-wgs-fixture.sh   # one-time; idempotent; writes to tests/.cache/wgs/ (gitignored)
  make pg-reset && make pg-up
  VARLENS_RUN_WGS_PERF=1 npx vitest run tests/perf/postgres-vcf-wgs-import.perf.test.ts
  VARLENS_RUN_WGS_PERF=1 npx vitest run tests/perf/sqlite-vcf-wgs-import.perf.test.ts
  node scripts/perf/compare-wgs-import.mjs
  make pg-down
  ```

  Each run writes a per-backend baseline artifact and a comparison file under `.planning/artifacts/perf/wgs-import/` (also gitignored). `BUDGET_S` per backend is `1.5×` the baseline. The Phase 9 escalation rule is "PG/SQLite ≤ 2.0×"; sustained ratios above that trigger a follow-up phase.

  PostgreSQL WGS query benchmarks are opt-in via `VARLENS_RUN_WGS_QUERY_PERF=1`. They write artifacts under `.planning/artifacts/perf/postgres-query/` and should be used before adding query indexes.

  **Current state (Phase 16/16.1/16.2, 2026-04-26):** PG VCF imports use `COPY FROM STDIN` via `pg-copy-streams`, with `search_document` populated by STORED generated columns on `variants`/`variant_sv`/`variant_str` (no FTS triggers, no per-batch bulk UPDATE). The dev container ships tuned postgresql.conf flags via `docker-compose.postgres.yml` (`max_wal_size=8GB`, `shared_buffers=2GB`, `wal_level=minimal`, etc.). Latest GIAB HG002 v4.2.1 numbers: **PG 97.28s vs SQLite 52.65s, ratio 1.85×** — comfortably under the ≤2.0× gate. Postgres is not yet strictly faster than SQLite (the residual gap is dominated by the COPY wire protocol vs SQLite's in-process call overhead); pushing under SQLite would require additional levers (binary COPY format, dropping per-batch ID reservation) tracked under future phases. The previous Phase 16 design that wrote `search_document` via a per-batch bulk UPDATE was 38.9% slower than the trigger path it replaced — confirmed via the `VARLENS_PG_IMPORT_PROFILE=1` instrumentation in `src/main/storage/postgres/postgres-import-profile.ts`, kept available for future debugging.

- **Build-perf harness**: `make perf-build` / `make perf-build-compare` (backed by `scripts/perf/measure-build.mjs` + `scripts/perf/compare-build.mjs`) time every `make ci`-class stage — lint, format (cold/warm each), typecheck, test, build, `rebuild:electron` cold/warm, `rebuild:node` — and record peak RSS per stage via GNU `/usr/bin/time -v` (falls back to no-RSS if GNU time isn't available). This is the harness Phase 1 used to prove the native-rebuild cache change; later phases re-run it rather than re-deriving new timing tooling.
  - Record a labelled baseline: `make perf-build LABEL=<name>` (optionally `ONLY=id,id` to run a subset of stages).
  - Compare two baselines: `make perf-build-compare BEFORE=<label> AFTER=<label>` — writes a markdown delta table classifying each stage `improved` / `regressed` / `unchanged` / `missing` / `new` / `failed`.
  - Artifacts land under `.planning/artifacts/perf/build/`: the raw per-run `<label>.json` files and `.time-*` scratch files are gitignored; the `.md` summaries (baselines and comparisons) are the exception and get committed, same precedent as `.planning/artifacts/perf/wgs-import/`.
  - Peak RSS is recorded deliberately, not just wall time — the June 2026 incident that motivated the memory clamps below (`--concurrency=off`, serialized typecheck, no `$(MAKE) -jN`) was a memory failure, and any change near those gates must show peak RSS did not regress.
  - `rebuild-native.mjs` clamps node-gyp's job fan-out via `VARLENS_NATIVE_JOBS` (validated, 1-8; falls back to `min(8, availableParallelism())` if unset or non-numeric) — the same June 2026 guardrail applied to the native compile. Measured: it does not speed up the cold compile (see the native-cache paragraph above), so treat it as a bound, not a performance lever.
- **Preload contract**: `tests/shared/types/preload-contract.test.ts` locks the IPC surface to `IpcResult<T>` return types. If you touch IPC, this test is your first-line guardrail.
- **Coverage**: `COVERAGE=1 vitest run --coverage`. The floors on critical paths hold for each file, not for their average. **Do not lower thresholds to make a failing suite pass** — add tests or fix the code.

## Code Style (non-obvious rules only)

A linter enforces formatting and generic TypeScript rules. What follows is what the linter cannot know.

- **Never use `console.log / console.error / console.warn` in application code.** Use the structured loggers:
  - Main process: `mainLogger` from `src/main/services/MainLogger` — `mainLogger.error(msg, 'source')`
  - Renderer: `logService` from `src/renderer/src/services/LogService` — `logService.error(msg, 'source')`
  - Documented exceptions: `logStore.ts` (bootstrap), `main.ts` (dev mode), `preload/index.ts` (no IPC yet), worker threads (no Electron IPC), `MainLogger`'s own construction-time fallback (electron-log/electron unavailable), `RecentDatabasesService.save()`'s nested fallback (used only when `mainLogger.warn` itself throws — routing back through `mainLogger` there would risk repeating the same failure).
- **IPC channels use `domain:action` naming** — `cases:list`, `variants:query`, `filter-presets:save`. Handlers are registered in `src/main/ipc/handlers/<domain>.ts` and return through `wrapHandler(...)`, which produces `IpcResult<T | SerializableError>`. The renderer **must** call `unwrapIpcResult(...)` at the edge — see `src/renderer/src/utils/ipc-result.ts` and its broad use across the renderer.
- **IPC domains now follow the domain-module pattern by default**: `src/shared/ipc/domains/<name>.ts` (contract) + `src/preload/domains/<name>.ts` (preload binding) + `src/main/ipc/domains/<name>.ts` (handler registration). Most shipped app-facing domains are already on this shape. The remaining flat registrations are intentional (`shell`, `shortlist`, `system`, `updater`), so new work should follow the domain-module pattern rather than the old flat style.
- **Desktop ↔ web parity manifest.** `src/shared/ipc/parity-manifest.ts` classifies every `window.api` method as `shared` (web dispatcher serves it), `adapter` (typed web client in `src/web/client/local-api.ts`), `desktop-only` (with its web UX) or `pending` (with an owner). A method without an entry is a typecheck error. To flip an entry (e.g. `pending` → `shared`): serve it in the web dispatcher, change its line in `src/shared/ipc/parity-manifest/*.ts` (pick `sharedRead` / `sharedWrite` / `sharedExempt` to match what the dispatcher audits), set `pending` in `scripts/parity-baseline.json` to the new count (it may never grow), and run `npx vitest run tests/shared/ipc`. The renderer must read the capability store (`canUse('<feature>')`, `stores/capabilityStore.ts`) around any call to a `desktop-only` or `pending` method; `scripts/parity/check-renderer-gates.mjs` (in `make agent-check` and `make test`) enforces it. Never feature-detect with `typeof window.api.x.y` or decide features with `isWebRuntime()`.
- **Vue components** use `<script setup lang="ts">` with Composition API. Props via `defineProps<T>()`, emits via `defineEmits<{...}>()`. Prefer composables in `src/renderer/src/composables/` for shared logic — do **not** put shared logic in components.
- **Process boundaries are lint errors.** `eslint.config.mjs` lists what renderer, preload, shared, main and web may not import from each other.
- **Desktop package contents.** `build.files` excludes packages only the web build needs. After adding or moving a runtime dependency, run `node scripts/release/desktop-packages.mjs --write`.
- **Don't add try/catch for control flow in main-process IPC paths** — `wrapHandler` already converts thrown errors into `SerializableError` with structured fields. Let errors throw.

## LLM-Sustainable Development

VarLens should stay easy for coding agents and humans to inspect in bounded context. Treat these as review gates for all new or substantially changed code:

- **Keep source files under 600 lines** whenever practical. Prefer 150-400 lines. If a touched file exceeds 600 lines, either split it by responsibility or explain in the PR why the boundary would be worse. Generated code, static fixtures, migrations, snapshots, and lockfiles are exempt.
- **Run `make agent-check` before PRs that touch authored source structure.** Existing oversized files are tracked in `scripts/agent-health-baseline.json`; they must not grow unless the PR explains why the added code cannot be split safely. The check also fails when an entry allows more than the file needs; run `node scripts/check-agent-health.mjs --tighten-baseline`.
- **Keep functions small and purpose-built.** A function over ~80 lines or with several unrelated branches should usually become smaller named helpers. The helper names should explain the domain step, not just the syntax.
- **One module, one reason to change.** Do not mix UI rendering, IPC calls, parsing, persistence, and business rules in one file unless the surrounding pattern already does so and the file remains small.
- **Make boundaries explicit.** Shared behavior belongs in typed contracts, composables, services, or parser modules with clear inputs and outputs. Avoid hidden global state and cross-layer imports that force agents to read half the repository to make a local change.
- **Prefer narrow context and narrow edits.** Before changing code, identify the owning module, nearest tests, and public contract. Do not perform opportunistic rewrites outside that scope.
- **Add or update tests at the behavior boundary.** For parser, IPC, storage, import/export, classification, and filtering changes, test the externally visible behavior rather than private implementation details.
- **Leave durable breadcrumbs only where useful.** If a repeated agent mistake needs prevention, add a short rule here or to the relevant `.planning/` note. Do not add broad advice like "write clean code"; if removing the sentence would not cause mistakes, cut it.
- **Split large work into reviewable PRs.** If a task touches more than one major boundary (for example import pipeline + storage + renderer), prefer staged PRs with `.planning/` specs or plans unless atomicity is required.
- **Preserve agent context hygiene.** Keep `AGENTS.md` lean and stable: commands, non-obvious architecture, project-specific rules, and gotchas belong here; long explanations, inventories, and volatile research belong in `.planning/`.

## UI / Vuetify Rules

Full pattern catalog in `.planning/docs/UI-PATTERNS.md`. The two that bite hardest:

- **Never use `surface-variant` for background colors.** VarLens's warm palette maps `surface-variant` to `#f5f2ef` against `surface` `#faf8f6` — white-on-white, invisible. Use `bg-grey-lighten-3` for subtle contrast (nested tables, expanded rows) or `secondary` `#424242` for strong contrast (tabs, toolbars).
- **`v-data-table-server` expand API**: `v-model:expanded` emits an **array of item keys (strings)**, not `{ value, item }` objects. Passing the wrong shape silently breaks row expansion.

## Domain Conventions

VarLens stores data from two very different input formats in **one unified schema**. Field naming follows a deliberate convention that is easy to get wrong:

- **`consequence`** → IMPACT level: `HIGH` | `MODERATE` | `LOW` | `MODIFIER`
- **`func`** → Sequence Ontology consequence term: `missense_variant`, `stop_gained`, `splice_acceptor_variant`, …

Both JSON-format imports and VCF imports (via VEP `CSQ` or SnpEff `ANN`) populate the same two fields with the same meaning. Don't swap them.

VCF import lives in `src/main/import/vcf/`. The pipeline is deliberately modular: `vcf-header-parser → vcf-line-parser → vcf-allele-splitter → vcf-annotation-parser → vcf-genotype-parser → VcfMapper → VcfStrategy`. `info-field-registry.ts` maps configured INFO fields to DB columns; everything else lands in the `info_json` column. Multi-sample VCFs create **one case per selected sample**.

Test data lives at `tests/test-data/vcf/` (GIAB Chinese Trio, chr22:29M–30.5M, annotated with VEP + SnpEff). Regenerate via `scripts/prepare-test-data.sh`.

## Planning & Documentation

- **All plans, specs, design docs, code reviews, and research notes go in `.planning/`.** Never put them in `docs/`.
- `.planning/specs/` for specifications, `.planning/plans/` for execution plans, `.planning/code-review/` for reviews, `.planning/artifacts/` for machine-generated artifacts (perf runs, inventories), `.planning/docs/` for long-form research notes that inform decisions.
- `docs/` is VitePress — **user-facing documentation only**. What ships on the website.

## Commit & PR Conventions

- **Branch & PR workflow.**
  - Never commit feature/work changes directly to `main`.
  - All implementation work must happen on a dedicated branch.
  - Every branch must be intended for a PR.
  - Use git worktrees when useful or when the current checkout should stay clean.
  - Only documentation/archive housekeeping may be committed directly to `main` if explicitly requested.
- **Conventional Commits.** Types used in this repo: `feat`, `fix`, `refactor`, `perf`, `test`, `docs`, `style`, `chore`, `ci`, `merge`. Optional scope in parentheses: `refactor(ipc): …`, `fix(renderer): …`. Read `git log --oneline -30` before opening a PR if you're unsure of current phrasing.
- **Release flow.** Versions are tagged `vX.Y.Z`. `.github/workflows/release.yml` **refuses to publish** if `build.yml` has not passed on the exact tagged SHA. Version tags must match the tagged package version, point to a commit reachable from freshly fetched remote `main`, and pass full local preflight. Waiting for Build to turn green before tagging is recommended to avoid the release workflow polling timeout; exact-SHA Build success remains a mandatory publication gate enforced by `release.yml`. Release no longer rebuilds that commit: it downloads `build.yml`'s installers for that exact SHA, verifies provenance, checksums, and expected filenames, applies Windows signing, and publishes.
- **Windows signing.** With `vars.ESIGNER_ENABLED == 'true'`, `release.yml` signs **every** Windows executable — app exe, elevate helper, uninstaller, installer, portable: **5 eSigner signatures per release** (quota 20/month) — by signing inside-out and re-wrapping the installers with `electron-builder --prepackaged` around `build.yml`'s unpacked app dir (carried in the promoted Windows zip, which is transport only and no longer a release asset). `--prepackaged` skips the pack step, so nothing is rebuilt and the fuses are untouched. Otherwise it publishes `build.yml`'s unsigned installers as built. The signing plan is an allowlist (`scripts/release/windows-signing/signing-plan.mjs`): a new shipped `.exe` fails the release until the plan and the count are updated. `win.signtoolOptions.sign` in `package.json` is inert unless `VARLENS_WINDOWS_SIGNING` is set, so ordinary packaging stays unsigned. Run the **Windows signing rehearsal** workflow (self-signed, no quota) after touching electron-builder, the Windows targets, or `scripts/release/`. Spec: `.planning/specs/2026-10-06-windows-sign-all-executables.md`.
- **PRs.** Small, focused, green CI. If a change spans shell + IPC + database, split it unless the atomicity is load-bearing. Reference the `.planning/` plan or review that motivates the change.

## Workflow Maintenance

- **GitHub Actions must stay pinned to full commit SHAs, not floating tags.** Use the form `uses: owner/repo@<full-sha> # owner/repo@vX.Y.Z` so the reference is immutable and Dependabot can still update it cleanly.
- `.github/dependabot.yml` already tracks the `github-actions` ecosystem. When updating or adding workflow actions, keep the human-readable tag comment on the same `uses:` line so Dependabot preserves and refreshes it.

## Security Defaults

- Electron window creation enforces `sandbox: true`, `contextIsolation: true`, `nodeIntegration: false`. See `src/main/index.ts`. **Do not weaken these.**
- Packaged builds harden Electron fuses via `scripts/configure-fuses.mjs`, invoked from electron-builder's `afterPack` hook. See the "Electron fuse baseline" subsection below.
- Large renderer-side runtimes such as `pdbe-molstar` should be loaded through Vite's asset graph, not via copied public JS files or raw `file://` script injection. Prefer lazy `import(...)` over bespoke script-tag loaders so Electron packaging stays deterministic across platforms.
- Renderer talks to main only through the typed `window.api` exposed by `src/preload/index.ts` — no raw `ipcRenderer`. Adding a new IPC channel means adding to the shared contract, preload, main handler, and (ideally) the preload contract test.
- External URLs are validated before `shell.openExternal`. Do not add a shortcut path that skips that validation.
- SQLite databases can be encrypted (`better-sqlite3-multiple-ciphers`). User keys are never logged; tests must not commit real user data.

### Electron fuse baseline

`scripts/configure-fuses.mjs` owns the packaged fuse configuration. `strictlyRequireAllFuses: true` forces the baseline to declare every fuse known to the pinned `@electron/fuses` version — an Electron upgrade that introduces a new fuse makes the build fail until the baseline declares an explicit value.

Current baseline (read the script for the authoritative list):

- `RunAsNode: false` — blocks repurposing the packaged binary as a generic Node.js runtime.
- `EnableCookieEncryption: true` — at-rest cookie encryption for the session.
- `EnableNodeOptionsEnvironmentVariable: false` — disables `NODE_OPTIONS` injection paths.
- `EnableNodeCliInspectArguments: false` — disables CLI inspector attachment.
- `EnableEmbeddedAsarIntegrityValidation: true` — validates the shipped asar against its hash; pairs with `OnlyLoadAppFromAsar` per Electron guidance (see https://www.electronjs.org/docs/latest/tutorial/asar-integrity).
- `OnlyLoadAppFromAsar: true` — refuses to launch the main app from any location other than `app.asar`.
- `LoadBrowserProcessSpecificV8Snapshot: false` — current default preserved.
- `GrantFileProtocolExtraPrivileges: false` — the renderer is served from `app://varlens` (`src/main/security/app-protocol.ts`), so no page needs `file://` to read other local files.
- `WasmTrapHandlers: true` — current default preserved. Selects hardware trap handlers for WebAssembly bounds checks; a performance choice, not a security boundary.
- `resetAdHocDarwinSignature: true` — re-ad-hoc-signs the macOS binary after fuse flipping so local ad-hoc builds remain launchable.

`WasmTrapHandlers` became configurable in **Electron 43**, whose fuse wire grew from 8 entries to 9. Under Electron 40 the fuse existed in `@electron/fuses` 2.x but could not be set, so the baseline deliberately omitted it; on Electron 43 `strictlyRequireAllFuses` fails the build until it is declared:

```
⨯ strictlyRequireAllFuses: The fuse wire in the Electron binary has 9 fuses
  but you only provided a config for 8 fuses
```

This is the guardrail working as intended. When a future Electron major grows the wire again, read the pristine binary's shipped defaults before choosing a value rather than guessing:

```bash
node -e 'require("@electron/fuses").getCurrentFuseWire("./node_modules/electron/dist/electron").then(console.log)'
```

Values read back as ASCII bytes — `48` is `'0'` (disabled), `49` is `'1'` (enabled).

The baseline lives only in `scripts/configure-fuses.mjs`. Do not reintroduce `build.electronFuses` in `package.json`; the hook owns the flip and `doAddElectronFuses` short-circuits when the declarative block is absent.

### Vite "dynamically imported but also statically imported" warnings

`npm run build` emits two of these. **Both are expected. Do not "fix" them by converting the dynamic import to a static one** — in both cases the `await import(...)` exists to defer _module evaluation at runtime_, not to split a chunk, so Vite's advice does not apply.

- `src/main/storage/postgres/migrations/definitions.ts`, dynamically imported by `src/main/database/startup.ts`. That module reads migration SQL off disk at module scope, so importing it eagerly would do Postgres file I/O for every SQLite user. `tests/main/database/database-startup.test.ts` locks this in with _"does not load postgres migration definitions for the default sqlite database"_ — making the import static fails that test.
- `src/main/ipc/handlers/import-logic.ts`, dynamically imported by `src/main/storage/sqlite/SqliteImportExecutor.ts`, so a test-injected delegate never drags the real import pipeline in.

Vite still warns because other modules import each one statically; that only means no separate chunk is produced, which was never the goal. The complete inventory of all accepted warnings in VarLens, including these two cases, lives in `.planning/docs/ACCEPTED-WARNINGS.md` — consult it before re-investigating any build warning.

## What NOT to do

- Do not introduce `console.*` calls.
- Do not widen IPC surface without adding types to `src/shared/ipc/domains/` (or `src/shared/types/api.ts` for legacy handlers).
- Do not import from a child of `src/renderer/src` into `src/main`. The renderer and main do not share a runtime; shared code goes through `src/shared/`.
- Do not lower coverage / lint / typecheck thresholds to make a failing suite pass. Add tests or fix the code.
- Do not put plans, specs, or reviews in `docs/`. Use `.planning/`.
- Do not commit `.planning/artifacts/perf/phase1/` run outputs — they are gitignored on purpose.
