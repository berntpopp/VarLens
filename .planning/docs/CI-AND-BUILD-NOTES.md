# CI, Build, and Benchmark Notes

Deep-dive reference extracted from `AGENTS.md` to keep the canonical agent contract compact. For day-to-day commands and mandatory rules, see `AGENTS.md`.

## Native-Module ABI Cache & Rebuild Internals

`better-sqlite3-multiple-ciphers` must match the Node ABI of the loading runtime (system Node for Vitest, Electron for the desktop app).

- **ABI cache (`.cache/native/<platform>-<arch>-<abi>/`)**: Added in 2026-08 so `rebuild:node` and `rebuild:electron` restore from disk instead of recompiling. First compile per ABI takes ~20–35 s (measured 34.56 s cold); warm ABI switches are a file copy (measured 0.09 s vs 33.33 s uncached baseline — see `.planning/artifacts/perf/build/compare-pre-phase1-to-post-phase1.md`). Entries are reused until the module version, Electron version, or ABI changes; unrelated lockfile edits do not trigger recompiles.
- **No `-f` on `@electron/rebuild`**: Passing `-f` disables both its skip logic and its cache. Correctness is enforced by `scripts/native/rebuild-native.mjs` checking the on-disk `.node` binary after every restore/compile, plus the mandatory CI step `node scripts/native/assert-native-abi.mjs <node|electron>` (which fails loud on "undetermined").
- **CI ABI coverage**: `assert-native-abi.mjs` runs after every native install across `build.yml` (`checks`, `unit-tests`, `package`), `docs.yml` (`build-screenshots`), and `.github/actions/setup-web-ci/action.yml` (shared by `build.yml`'s `web-ci`/`ui-gates`, `web-ci.yml`, and `publish-web.yml`). `docs.yml`'s `deploy` job intentionally uses `npm ci --ignore-scripts` and skips the native check because it only runs VitePress.
- **Electron ABI prebuilds**: Upstream publishes no prebuild for Electron 43's ABI 148 (published range 121–146). Electron 42 (ABI 146) had one; bumping to 43 moved `build.yml` from ~10 min to 14.1 min. Always check upstream prebuild coverage when bumping Electron.
- **Lazy `dlopen` gotcha**: `require('better-sqlite3-multiple-ciphers')` loads lazily (`lib/database.js:48`), so importing the module succeeds against a wrong-ABI binary. Force a real `dlopen` by constructing a `Database`:

  ```bash
  node -e "const D=require('better-sqlite3-multiple-ciphers'); const d=new D(':memory:'); d.exec('select 1'); console.log('ok')"
  ```

  Inside the rebuild script itself, `dlopen` the `.node` file directly before requiring the package.

- **`.forge-meta` retry internal**: `scripts/native/rebuild-native.mjs` clears `<modulePath>/build/<buildType>/.forge-meta` — an undocumented internal of `@electron/rebuild@4.2.0` (`module-rebuilder.js`'s `metaPath`) that otherwise lets `@electron/rebuild` silently skip a rebuild. Re-verify this path when upgrading `@electron/rebuild`.

## Local Preflight, Scratch Directories, and Receipts

Detailed policy lives in `.planning/specs/2026-10-06-local-first-ci-build-optimization.md`.

- **Execution model**: Preflight serializes heavyweight work and Node/Electron ABI consumers, installs dependencies once when validated inputs change, creates disposable PostgreSQL/container resources, and packages with `--publish never`. It does not source developer env files; Vite's auto-loaded `.env`, `.env.local`, and production env files must be moved aside.
- **Worktree hooks**: `make hooks-install` configures `extensions.worktreeConfig` for the current worktree only and refuses if unrelated hooks/config exist. Re-run in each worktree. On hosts requiring Electron's test sandbox opt-out, pass `PREFLIGHT_ARGS=--electron-no-sandbox` or set `git config --worktree varlens.ciNoSandbox true` (confined to test launches and bound into the receipt).
- **Scratch directory**: Large gate scratch data (Trivy DB, image export, builder config) lives under `~/.cache/varlens-ci/scratch/` instead of `os.tmpdir()` because `/tmp` is often tmpfs and counts against `systemd-run -p MemoryMax=…`. Override with an absolute `VARLENS_CI_SCRATCH_DIR`. Stage children still use ambient `TMPDIR`. Vitest transform copies live per worktree in `node_modules/.vite-temp/vitest/` (`scripts/vitest/transform-temp.mjs`); test code keeps the host temp dir.
- **Receipts**: Pass receipts bind clean commit/tree SHA, merge-base, gate policy, tool versions, installed dependencies, and output bytes. Ignored source/build-input files (including local Git excludes) block readiness; known generated fixture bytes are bound into the receipt. Each push fetches the base and refreshes outgoing-history secret scans and current container advisories. Receipts are local conveniences, not attestations — other-OS packages, hosted merge results, signing, and publication provenance still require hosted CI evidence.

## WGS PostgreSQL Benchmarks (Opt-In)

Phase 9 introduced gated WGS import benchmarks for both backends (`VARLENS_RUN_WGS_PERF=1`; never run in CI):

```bash
scripts/postgres/download-wgs-fixture.sh   # one-time; idempotent; writes to tests/.cache/wgs/ (gitignored)
make pg-reset && make pg-up
VARLENS_RUN_WGS_PERF=1 npx vitest run tests/perf/postgres-vcf-wgs-import.perf.test.ts
VARLENS_RUN_WGS_PERF=1 npx vitest run tests/perf/sqlite-vcf-wgs-import.perf.test.ts
node scripts/perf/compare-wgs-import.mjs
make pg-down
```

- Artifacts land under `.planning/artifacts/perf/wgs-import/` (gitignored). `BUDGET_S` per backend is `1.5×` baseline; escalation rule is `PG/SQLite ≤ 2.0×`.
- PostgreSQL WGS query benchmarks are opt-in via `VARLENS_RUN_WGS_QUERY_PERF=1` (artifacts under `.planning/artifacts/perf/postgres-query/`) and should be run before adding query indexes.
- **Current state (Phase 16/16.1/16.2, 2026-04-26)**: PG VCF imports use `COPY FROM STDIN` via `pg-copy-streams`, with `search_document` populated by STORED generated columns on `variants`/`variant_sv`/`variant_str` (no FTS triggers, no per-batch bulk UPDATE). Dev Postgres ships tuned flags in `docker-compose.postgres.yml` (`max_wal_size=8GB`, `shared_buffers=2GB`, `wal_level=minimal`). Latest GIAB HG002 v4.2.1 numbers: **PG 97.28s vs SQLite 52.65s (1.85×)**, under the `≤ 2.0×` gate. The residual gap is COPY wire protocol vs SQLite in-process overhead; further levers (binary COPY, dropping per-batch ID reservation) are tracked for future phases. The earlier bulk-UPDATE `search_document` design was 38.9% slower than triggers — confirmed via `VARLENS_PG_IMPORT_PROFILE=1` (`src/main/storage/postgres/postgres-import-profile.ts`), kept for debugging.

## Build-Perf Harness & Memory Clamps

`make perf-build` / `make perf-build-compare` (`scripts/perf/measure-build.mjs` + `scripts/perf/compare-build.mjs`) time every `make ci`-class stage (lint, format cold/warm, typecheck, test, build, `rebuild:electron` cold/warm, `rebuild:node`) and record peak RSS via GNU `/usr/bin/time -v`.

- Record baseline: `make perf-build LABEL=<name>` (optional `ONLY=id,id`).
- Compare baselines: `make perf-build-compare BEFORE=<label> AFTER=<label>` (classifies stages `improved` / `regressed` / `unchanged` / `missing` / `new` / `failed`).
- Artifacts under `.planning/artifacts/perf/build/`: raw `<label>.json` and `.time-*` are gitignored; `.md` summaries are committed.
- **June 2026 memory clamps**: `--concurrency=off` on ESLint, serialized `typecheck`, no `$(MAKE) -jN`, and `VARLENS_NATIVE_JOBS` (1–8, default `min(8, availableParallelism())`) in `rebuild-native.mjs` prevent RSS blowups (e.g. ESLint `--concurrency=auto` used 34.6 GB vs 3.4 GB). Any change near those gates must verify peak RSS did not regress. `VARLENS_NATIVE_JOBS` is a memory bound, not a speedup lever.

## Electron Fuse Baseline & Electron 43 Upgrade History

`scripts/configure-fuses.mjs` owns packaged fuse hardening (invoked via `afterPack`; never reintroduce `build.electronFuses` in `package.json`). `strictlyRequireAllFuses: true` fails the build whenever an Electron major adds a fuse until explicitly declared.

Current baseline (check the script for the authoritative list):

- `RunAsNode: false` — blocks repurposing the binary as generic Node.js.
- `EnableCookieEncryption: true` — at-rest cookie encryption.
- `EnableNodeOptionsEnvironmentVariable: false` — disables `NODE_OPTIONS` injection.
- `EnableNodeCliInspectArguments: false` — disables CLI inspector attachment.
- `EnableEmbeddedAsarIntegrityValidation: true` — validates `app.asar` hash; pairs with `OnlyLoadAppFromAsar`.
- `OnlyLoadAppFromAsar: true` — refuses to launch outside `app.asar`.
- `LoadBrowserProcessSpecificV8Snapshot: false` — default preserved.
- `GrantFileProtocolExtraPrivileges: false` — renderer uses `app://varlens` (`src/main/security/app-protocol.ts`), not `file://`.
- `WasmTrapHandlers: true` — default preserved (hardware trap handlers for Wasm bounds checks; performance, not a security boundary).
- `resetAdHocDarwinSignature: true` — re-ad-hoc-signs macOS binary after fuse flipping.

**Electron 43 history**: The fuse wire grew from 8 to 9 entries when `WasmTrapHandlers` became configurable (`strictlyRequireAllFuses` failed until declared). When a future Electron major grows the wire, inspect the pristine binary's defaults before choosing a value (`48` = `'0'`, `49` = `'1'`):

```bash
node -e 'require("@electron/fuses").getCurrentFuseWire("./node_modules/electron/dist/electron").then(console.log)'
```

## Expected Vite Dynamic-Import Warnings

`npm run build` emits two `"dynamically imported but also statically imported"` warnings. **Both are intentional — do not convert them to static imports.** The `await import(...)` defers _runtime module evaluation_, not chunk splitting:

1. `src/main/storage/postgres/migrations/definitions.ts` (dynamically imported by `src/main/database/startup.ts`): reads migration SQL off disk at module scope; eager import would do Postgres file I/O for SQLite users and fails `tests/main/database/database-startup.test.ts`.
2. `src/main/ipc/handlers/import-logic.ts` (dynamically imported by `src/main/storage/sqlite/SqliteImportExecutor.ts`): keeps test-injected delegates from pulling in the real import pipeline.

Full inventory of accepted warnings: `.planning/docs/ACCEPTED-WARNINGS.md`.
