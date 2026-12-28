# AGENTS.md

Canonical agent contract for VarLens. Read before working; `CLAUDE.md` imports this and only adds Claude-specific notes. Deep dives (ABI benchmarks, WGS Postgres numbers, build-perf harness, 9-fuse list, preflight internals) live in `.planning/docs/CI-AND-BUILD-NOTES.md`.

## Project Overview

Electron desktop app for **offline genetic variant analysis** (JSON/VCF import, local encrypted SQLite, filtering, cohort analysis, ACMG classification, HPO matching, export) plus an opt-in PostgreSQL web mode. Ships as signed installers for Windows, macOS (Apple Silicon), and Linux.

## Tech Stack

| Layer        | Choice                                                                               |
| ------------ | ------------------------------------------------------------------------------------ |
| Runtime / UI | Electron 43 (main + preload + renderer) / Vue 3.5 + Vuetify 4 + Pinia 4 + Vue Router |
| Build / Lang | electron-vite 6 + Vite 7 / TypeScript 6 (strict)                                     |
| DB / Queries | `better-sqlite3-multiple-ciphers` (encrypted SQLite) / Kysely (types only)           |
| Tests        | Vitest (unit/integration, happy-dom) + Playwright `_electron` (E2E)                  |
| Docs / CI    | VitePress (`docs/`) / GitHub Actions (Windows, Ubuntu, macOS)                        |

Match `.nvmrc` Node (`24.15.0` at time of writing) and npm ≥ 11.

## Repository Layout

```
src/{main,preload,renderer,shared,web}/  Electron processes, contextBridge, Vue SPA, shared contracts, web server
tests/{e2e,ui-gates,...}/                Playwright E2E/UI gates; Vitest mirrors src/
.planning/                               Specs, plans, reviews, artifacts, research notes — NOT user docs
docs/                                    VitePress user-facing docs only
scripts/                                 Build helpers, CI gates, native rebuild, perf comparison
.github/                                 CI workflows (build.yml, release.yml, web-ci.yml, publish-web.yml)
Makefile                                 Canonical command surface — mirrored by GitHub Actions
```

## Setup & Native-Module Dual-Rebuild

```bash
npm ci                 # installs deps; postinstall builds/restores native addon for Electron
make hooks-install     # installs fail-closed pre-push hook for this worktree
make tools-setup       # installs checksum-verified actionlint, ShellCheck, Gitleaks, Trivy
make dev               # rebuild for Electron + start electron-vite dev server
```

Windows requires Visual Studio Build Tools ("Desktop development with C++").

**Critical gotcha (`better-sqlite3-multiple-ciphers` ABI):** System Node (Vitest) and Electron use different Node ABIs. Switch with `make rebuild-node` (before Vitest) and `make rebuild` (before `make dev` / `make dist`). If tests fail with `ERR_MODULE_NOT_FOUND` on `out/main/db-worker.js` or native-load errors, run `make rebuild-node` and retry.

- Never run `electron-builder install-app-deps` (broken; `npmRebuild: false` is intentional) or pass `-f` to `@electron/rebuild` (disables `.cache/native/`).
- Correctness is enforced by `scripts/native/rebuild-native.mjs` and CI's `node scripts/native/assert-native-abi.mjs <node|electron>`.
- Bare `require('better-sqlite3-multiple-ciphers')` loads lazily and does **not** verify ABI — construct `new Database(':memory:')` to force `dlopen`. Re-verify `.forge-meta` retry logic when upgrading `@electron/rebuild`. See `.planning/docs/CI-AND-BUILD-NOTES.md`.

## Canonical Commands

The **Makefile is the source of truth**. Never fan out with `$(MAKE) -j`, ESLint `--concurrency=auto`, or parallel `typecheck`.

| Command                                                  | Purpose                                                                     |
| -------------------------------------------------------- | --------------------------------------------------------------------------- |
| `make dev` / `make web-dev`                              | Electron dev server / local Postgres web server (`:8787`)                   |
| `make lint` / `lint-check` / `format` / `format-check`   | ESLint / Prettier (write vs check)                                          |
| `make typecheck`                                         | Serialized `vue-tsc` + `tsc` (node, tests, sim, web) + contract typecheck   |
| `make test` / `test-affected` / `test-coverage`          | Node-ABI rebuild + Vitest (all / branch-affected / per-file coverage)       |
| `make agent-check`                                       | Source-size guardrails + renderer parity capability checks                  |
| `make build` / `make dist` / `make dist-{linux,mac,win}` | `electron-vite build` / build + package                                     |
| `make ci`                                                | Local minimum: `lint-check` + `format-check` + `typecheck` + `test`         |
| `make quick`                                             | Cached edit feedback; insufficient for push                                 |
| `make preflight` / `make preflight-full`                 | Applicable / all local gates against freshly fetched base                   |
| `make workflows` / `hooks-install` / `tools-setup`       | Workflow/shell/SHA-pin checks, worktree hook, verified tools                |
| `make ci-startup-smoke` / `core-flow-gates`              | Electron startup smoke / import-filter-export-ACMG-delete E2E               |
| `make ui-gates` / `perf-interaction-gates`               | Web axe + Lighthouse budgets / Electron table CLS-INP-query gates           |
| `make docs-dev` / `make docs`                            | VitePress user docs                                                         |
| `VARLENS_WEB=1 make {dev,test,ci}`                       | Desktop-default mode toggle: adds web layer (`web-gate` static+integration) |

**Completion & push gates:**

- Run `make ci` before claiming work is done; run `make preflight-full` for Electron lifecycle, IPC, workers, or packaging (`PREFLIGHT_ARGS=--clean-install` for dependency/build changes).
- Worktree `pre-push` (`make hooks-install`) runs a fast tiered push gate by default (clean outgoing HEAD, secret scan, workflows, affected/required checks) and shares pass receipts by **tree SHA** across commits/rebases; opt into full preflight on push with `VARLENS_PUSH_GATE=full`, or run `make preflight` / `make preflight-full` before marking a PR ready.
- Branch deletions skip builds. Never bypass with `--no-verify`, `[skip ci]`, or missing tools/DBs. Iterate in draft PRs, then batch a verified push before ready-for-review.
- Hosts needing Electron's sandbox opt-out pass `PREFLIGHT_ARGS=--electron-no-sandbox` or set `git config --worktree varlens.ciNoSandbox true`. Scratch-dir, `.env`, and receipt internals: `.planning/docs/CI-AND-BUILD-NOTES.md` and `.planning/specs/2026-10-06-local-first-ci-build-optimization.md`.

## Testing

- **Vitest**: `tests/` mirrors `src/` (`main`: Node, `renderer`: happy-dom). `make test` runs `make rebuild-node`; run it manually before direct `npx vitest`.
- **Playwright Electron E2E**: Runs against built `out/main/index.js` (`make build`). Always launch via `launchSeededApp` (`tests/e2e/helpers/seeded-app.ts`), never raw `electron.launch` (`tests/scripts/e2e-specs.test.ts`).
- **Gates**: `make core-flow-gates`, `make ci-startup-smoke` (release blocker), `make perf-interaction-gates` (CLS ≤ 0.02, INP < 200 ms, 1 query/sort, no stale render). Renderer perf claims require `scripts/perf/compare-phase1.mjs` before/after output.
- **UI gates** (`make ui-gates-build ui-gates`, `ui-gates-axe`, `ui-gates-lighthouse`): axe WCAG 2.2 A/AA (0 serious/critical, light & dark) + Lighthouse desktop budgets (Perf ≥ 0.95, A11y/BP = 1, CLS ≤ 0.02; mobile recorded only, skipped on PRs via `UI_GATES_SKIP_MOBILE=1`). Known defects live in `tests/ui-gates/support/known-failures.ts` — never add regressions or relax budgets.
- **Types, contracts, coverage**: `npm run typecheck:tests` checks `scripts/typecheck-tests-baseline.json` (`--update` after fixing). `tests/shared/types/preload-contract.test.ts` locks `IpcResult<T>`. Coverage floors (`COVERAGE=1 vitest run --coverage`) apply **per file** — never lower thresholds.
- **Benchmarks**: Opt-in WGS Postgres (`VARLENS_RUN_WGS_PERF=1`, `VARLENS_RUN_WGS_QUERY_PERF=1`) and build-perf (`make perf-build`) are documented in `.planning/docs/CI-AND-BUILD-NOTES.md`.

## Code Style (Non-Obvious Rules)

- **No `console.log/error/warn` in app code.** Use `mainLogger` (`src/main/services/MainLogger`) in main and `logService` (`src/renderer/src/services/LogService`) in renderer. Exceptions: `logStore.ts`, `main.ts` (dev), `preload/index.ts`, worker threads, `MainLogger` fallback, `RecentDatabasesService.save()` nested fallback.
- **IPC**: `domain:action` channels return via `wrapHandler(...)` → `IpcResult<T | SerializableError>`; renderer calls `unwrapIpcResult(...)`. New domains follow `src/{shared,preload,main}/ipc/domains/<name>.ts` (only `shell`, `shortlist`, `system`, `updater` remain flat). Don't add `try/catch` for control flow in main IPC handlers.
- **Desktop ↔ web parity**: Classify every `window.api` method in `src/shared/ipc/parity-manifest.ts` (`shared`, `adapter`, `desktop-only`, `pending`). When flipping `pending` → `shared`, decrement `scripts/parity-baseline.json` (never grows) and run `npx vitest run tests/shared/ipc`. Guard `desktop-only`/`pending` calls in renderer with `canUse('<feature>')` (`stores/capabilityStore.ts`, checked by `scripts/parity/check-renderer-gates.mjs`) — never `typeof window.api.x.y` or `isWebRuntime()`.
- **Vue & packaging**: Use `<script setup lang="ts">`, `defineProps<T>()`, `defineEmits<{...}>()`, and composables in `src/renderer/src/composables/`. Process import boundaries are ESLint errors. Run `node scripts/release/desktop-packages.mjs --write` after adding/moving runtime dependencies.

## LLM-Sustainable Development

- Keep authored source files **< 600 lines** (prefer 150–400) and functions < ~80 lines with single responsibility and explicit boundaries.
- Run `make agent-check` on structural edits. Oversized files in `scripts/agent-health-baseline.json` must not grow without PR justification; tighten via `node scripts/check-agent-health.mjs --tighten-baseline`.
- Prefer narrow edits, behavior-boundary tests, staged PRs across major boundaries, and a lean `AGENTS.md`.

## UI / Vuetify Rules

Full catalog: `.planning/docs/UI-PATTERNS.md`.

- **Never use `surface-variant` for backgrounds** (`#f5f2ef` on `#faf8f6` is invisible). Use `bg-grey-lighten-3` (subtle) or `secondary` `#424242` (strong).
- **`v-data-table-server` `v-model:expanded`** emits `string[]` item keys, not `{ value, item }` objects.

## Domain Conventions

- Unified JSON/VCF (VEP `CSQ`, SnpEff `ANN`) fields: **`consequence`** = IMPACT (`HIGH` | `MODERATE` | `LOW` | `MODIFIER`); **`func`** = SO term (`missense_variant`, `stop_gained`, …). Never swap.
- VCF pipeline (`src/main/import/vcf/`): `vcf-header-parser → vcf-line-parser → vcf-allele-splitter → vcf-annotation-parser → vcf-genotype-parser → VcfMapper → VcfStrategy`. Configured INFO fields map via `info-field-registry.ts`; others go to `info_json`. Multi-sample VCFs create one case per selected sample. Test VCFs: `tests/test-data/vcf/` (`scripts/prepare-test-data.sh`).

## Planning, Commits, Releases & Workflows

- **Docs**: Plans, specs, reviews, artifacts, research notes → `.planning/{specs,plans,code-review,artifacts,docs}/`. `docs/` is VitePress user docs only.
- **Branches & commits**: Never commit work directly to `main`; use dedicated PR branches/worktrees. Conventional Commits: `feat`, `fix`, `refactor`, `perf`, `test`, `docs`, `style`, `chore`, `ci`, `merge`.
- **Releases (`vX.Y.Z`)**: Tag must match `package.json`, be reachable from `origin/main`, and pass exact-SHA `build.yml`. `release.yml` promotes verified installers (never rebuilds). With `vars.ESIGNER_ENABLED == 'true'`, Windows signs all 5 executables inside-out via `electron-builder --prepackaged` (`scripts/release/windows-signing/signing-plan.mjs`; spec: `.planning/specs/2026-10-06-windows-sign-all-executables.md`). Run the self-signed Windows signing rehearsal workflow after packaging/signing changes.
- **Workflow SHA pinning**: Pin every third-party GitHub Action to a full 40-char SHA with same-line tag comment (`uses: owner/repo@<sha> # owner/repo@vX.Y.Z`) for immutability and Dependabot updates.

## Security Defaults & Accepted Build Warnings

- Electron windows enforce `sandbox: true`, `contextIsolation: true`, `nodeIntegration: false` (`src/main/index.ts`). **Never weaken.**
- Packaged builds harden fuses via `scripts/configure-fuses.mjs` (`strictlyRequireAllFuses: true`; never add `build.electronFuses` in `package.json`). Fuse list & upgrade probe: `.planning/docs/CI-AND-BUILD-NOTES.md`.
- Load large renderer runtimes (`pdbe-molstar`) via Vite lazy `import(...)`, never copied public JS or `file://` scripts. Renderer uses typed `window.api` only (no raw `ipcRenderer`). Validate external URLs before `shell.openExternal`. Never log SQLite keys or commit real user data.
- `npm run build` emits two expected Vite `"dynamically imported but also statically imported"` warnings (`migrations/definitions.ts`, `import-logic.ts`) for intentional runtime deferral — do not convert to static imports (`.planning/docs/ACCEPTED-WARNINGS.md`).

## What NOT to Do

- Never introduce `console.*` in application code.
- Never widen IPC without typed contracts in `src/shared/ipc/domains/` (or `src/shared/types/api.ts`).
- Never import `src/renderer/src` into `src/main` — share via `src/shared/`.
- Never lower coverage, lint, or typecheck thresholds to pass a failing suite.
- Never put plans/specs/reviews in `docs/`, or commit gitignored `.planning/artifacts/perf/phase1/` outputs.
