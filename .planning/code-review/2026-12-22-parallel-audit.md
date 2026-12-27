# VarLens audit, 2026-12-22 (HEAD c5be0aa8)

Nine parallel agents, one per subsystem. No repository source was changed. Open issues #743-#750 and `.planning/issues` were excluded.

**Check column**
- **Rerun**: the coordinator reran the repro or an independent test and saw the failure.
- **Source**: the coordinator confirmed the cause in the source; the agent ran the repro.
- **Agent**: only the agent checked it. "(read)" means by code reading only.

Effort: S = hours, M = about a day or two, L = larger.

## P1: wrong clinical results or data loss

| # | Bug | Where | Fix | Effort | Check |
|---|---|---|---|---|---|
| 1 | Desktop drops the genome build for VEP, MyVariant and SpliceAI, so GRCh37 variants are looked up as GRCh38 and can show another gene's scores | `src/preload/window-api/core-api.ts:200,212,217` | Forward the argument or expose the domain objects directly; add a pass-through test over `createWindowApi()` | S | Rerun |
| 2 | Overwriting a case with a valid file that yields 0 variants deletes the curated case and reports success. SQLite reproduced; Postgres has the same gap (read) | `src/main/workers/import-worker.ts:317-419`, `src/main/ipc/handlers/batch-import-session.ts` | Refuse to replace a case with 0 variants unless confirmed | S/M | Rerun |
| 3 | "Use" on a VEP-only transcript sets cDNA, protein change, inheritance and HPO score to null; unrecoverable if the import stored no transcript rows | `src/renderer/src/components/TranscriptSection.vue:154-166` | Request `hgvs=1` and map it, keep inheritance and HPO, join `func` with `&`; disable "Use" until then | S | Rerun |
| 4 | 35 X/Y shared genes (SHOX, CRLF2, CSF2RA...) sit on chrY only for GRCh38, so panels miss chrX calls and CNVs get no gene content | `scripts/build-gene-reference-db.ts:311`, `resources/gene_reference.db` | Prefer X for PAR genes, regenerate, assert none is on Y | S | Rerun |
| 5 | Deleting an active gene panel removes the restriction while the "Panels" chip stays | `src/shared/filters/panel-intervals.ts:137`, `src/main/database/panel-interval-resolution.ts:105`, `src/main/storage/postgres/postgres-panel-interval-resolver.ts:166` | Error on unknown panel id; prune deleted ids in the renderer | S/M | Rerun |
| 6 | Burden HIGH/MOD/LOW chips drop `&`-joined terms (4 carriers instead of 10 in the test data). Filter drawers use the same exact match | `src/renderer/src/components/association/AssociationConfigPanel.vue:337`, `src/main/database/variant-where-builder.ts:152` | Chips send the impact column; match `func` per `&` term on both backends | S/M | Rerun |
| 7 | `NOT` search drops rows with NULL annotations: cohort view for all terms, case view too for HGVS terms | `src/main/database/search/cohort-search-emitter.ts`, `search-clause-emitter.ts`, `src/main/storage/postgres/postgres-cohort-summary-query.ts:345` | Wrap each term in `COALESCE(..., false)` | S | Rerun |
| 8 | Postgres case search returns nothing for hyphenated genes (HLA-A, MT-CO1, TTN-AS1; 16% of symbols) and every row for symbol-only or non-ASCII terms | `src/main/storage/postgres/PostgresVariantReadRepository.ts:96-142` | Quote tokens, keep Unicode letters, return FALSE when no token survives | S | Rerun |
| 9 | Desktop cohort export stops at 100,000 rows with no notice; default sort loses the rarest variants | `src/main/workers/cohort-export.ts:23,127` | Refuse above the limit like the case export, or report truncation in UI and sheet | S | Source (two agents reproduced it) |
| 10 | ZIP import skips plain `.vcf` entries with no error | `src/main/import/ZipExtractor.ts:329` | Use the shared `isImportableVariantFileName`; list ignored entries | S | Rerun |
| 11 | Contradictory ACMG evidence never gives VUS (PS1+PS3+BS1 = Pathogenic). Docs say the point system decides; the 2015 rules do | `src/shared/acmg/acmg-calculator.ts:156-212`, `docs/features/annotations.md:24` | Clinical decision: VUS on conflict, or classify by points | S | Rerun |

## P2: reliability and security

| Bug | Where | Effort | Check |
|---|---|---|---|
| Losing one DB connection during a save or export crashes the web server for everyone | Pool setup, `src/main/storage/postgres/PostgresStorageSession.ts:242`; add `pool.on('connect', c => c.on('error', ...))`. `streamLongQuery` must also reject on client error | S | Rerun |
| SIGTERM never completes while a browser tab is open; cleanup is skipped | `src/web/server.ts:288`; add a `preClose` hook and a deadline | S | Source |
| Live updates stop for good after a dropped stream or own password change | `src/web/client/sse.ts:18-60` | S/M | Source |
| Web audit trail does not record which case was deleted, changed or read | `src/web/server/audit.ts:101-150` | M | Source |
| A single ACMG edit is saved even if its audit entry fails | `src/main/storage/sqlite/sqlite-write-dispatch.ts:136` | S | Rerun |
| Case delete and metadata save fail at once with "database is locked" during an import | `src/main/workers/delete-operations.ts:70`, `src/main/database/BaseRepository.ts:50`; use `.immediate()` | S | Rerun |
| Import fails if a summary rebuild holds the lock too long | `src/main/workers/worker-db.ts:55` | S/M | Agent |
| One long random insertion (about 10 kb) aborts the whole Postgres VCF import | migration `0009_idx_variants_coords.sql`; key on a hash | M/L | Rerun (index only) |

## P2: clinical and statistics

| Bug | Where | Effort | Check |
|---|---|---|---|
| "De novo" returns inherited variants when a parent is missing (1000 instead of 10 with no parents) | `src/shared/sql/inheritance-sql.ts` | S | Rerun |
| Constant covariate (e.g. single-sex cohort) removes every logistic p-value | `src/main/statistics/burden.ts`, `logistic.ts` | S | Rerun |
| Firth fallback reports Wald p-values, far too weak for case-only genes (8/50 v 0/200: 4.7e-3 v Fisher 1.6e-6) | `src/main/statistics/burden.ts`; use penalised LR | M | Rerun |
| Burden gene list is upper-cased, so `C9orf72` matches nothing | `AssociationConfigPanel.vue:432` | S | Rerun |
| Burden analysis offers only the first 1000 cases | `src/renderer/src/composables/useAssociation.ts:70` | S | Agent |
| Evidence ranking scores compound loss-of-function terms 2 instead of 7 | `src/shared/config/evidence-rulesets/varvis-template.ts` | M | Rerun |
| Weighted shortlist ignores sex for chrX/Y copy number | `src/main/services/scoring/score-cnv.ts` | S/M | Rerun (duplication) |
| VEP "preferred transcript" is never MANE or canonical | `src/main/services/api/VepApiClient.ts:308` | M | Agent |
| gnomAD filter box takes a fraction in case view, a percent in cohort view | `FilterDrawer.vue:243`, `CohortFilterDrawer.vue:296` | S | Source |
| Undo of a global ACMG change can erase the stored class | `src/renderer/src/composables/useAcmgUndo.ts:111,160` | S | Source |

## P2: import

| Bug | Where | Effort | Check |
|---|---|---|---|
| Wrapped columnar JSON fails between 500 and 800 rows at 163 columns | `src/main/import/format-detection.ts:15` | S | Rerun |
| `""` and `"."` stay text in SQLite numeric columns; rare-variant filter hides them, `cadd >= 20` matches them | `src/main/import/transforms/FieldMapper.ts` | S | Rerun |
| One gnomAD AF value is applied to every ALT | `src/main/import/vcf/info-field-registry.ts:143` | S | Source |
| `&`-joined VEP frequency or CADD values become null | `vcf-csq-extractor.ts:13-20,71-76` | S | Agent |
| Decimal GQ is discarded and passes `minGq` | `vcf-genotype-parser.ts:58,121` | S | Agent |
| CNVkit and gCNV files are not recognised; copy number is lost | `caller-detector.ts`, `variant-type-detector.ts:15` | S | Agent |
| Multi-sample object JSON imports only the first sample, no warning | JSON object mapper | S/M | Agent |

## P2: user interface

| Bug | Where | Effort | Check |
|---|---|---|---|
| Panel BED export always fails on desktop | `src/preload/domains/panels.ts:25`, `src/main/ipc/handlers/panels.ts:323` | S | Source |
| Failed panel saves report success; genes are lost | `usePanelManager.ts:144`, `PanelEditorDialog.vue:399` | S | Rerun |
| Table `refresh` re-reads its page cache | `VariantTable.vue:461,652` | S | Source |
| Reload after a data change can join an older request | `useOffsetPagination.ts:241-249` | S | Agent |
| Editing an active panel's genes does not reload the table | table `filterKey` | S | Agent |
| Clearing a numeric column filter applies `<= 0` | `NumericColumnFilter.vue:98` | S | Rerun |
| Gene, cDNA and protein column filters accept only listed values; list omitted above 50 | `TextSuggestColumnFilter.vue:8` | S | Source |
| New cohort name is created but not assigned | `CohortCombobox.vue:70-78` | S | Rerun |
| "This Case" comment is dropped in "All" scope | `useAnnotationDialogs.ts:267-285` | S | Rerun |
| Case multi-selection survives search and database switch; "Delete selected" would include hidden cases | `CaseList.vue:320,563` | S | Agent |
| Failed background VCF import gives no notice | `VcfImportDialog.vue:674-688` | S | Agent |
| Shortlist does not follow edits to its ranking; Impact sorts alphabetically | `useShortlistQuery.ts`, `shortlist-table-helpers.ts:20` | S | Agent |
| Export "Active Filters" sheet omits active filters | `cohort-export.ts`, `export-logic.ts`, `export-pipeline.ts` | S | Agent |
| Cached VEP result breaks when offline | `src/main/ipc/handlers/vep.ts` | S | Agent |
| Web Database Overview always shows 0 starred and 0 ACMG | `PostgresOverviewRepository.ts:134-141` | S | Source |

## CPU, memory and speed (agent measurements on a shared machine, not repeated)

| Item | Measured | Change | Effort |
|---|---|---|---|
| JSON import | 26.2 s v 2.0 s for VCF (30,000 variants) | Parser options in `import-mapper-pipeline.ts:78`; parsing stage 11.2 s to 5.2 s | S |
| Five redundant SQLite indexes | 41 of 376 MB; insert about 4.1 to 2.1 s, delete about 4.9 to 3.2 s | Drop them; `cohort-summary-case-add.ts:172` refers to one by name | M |
| Postgres case search ignores its index | 159-171 ms v 7-9 ms | Rewrite as `id IN (UNION ALL)`; do with P1 #8 | S/M |
| Postgres JIT | about 1,040 to 480-695 ms on one filter | `jit=off` on pooled connections | S |
| Unused Postgres index `idx_variants_coord_hash_case` | 38 MB, 0 scans | Drop, or use it for the long-allele fix | M |
| Web association runs | event loop stalls up to 494 ms | Yield by time or use the statistics worker | S |
| Cohort export paging | 17.0 s by gene for 100,000 rows (another agent saw 6-8 s) | Stream one statement | M |
| Case column metadata cache | 342 ms cold; any write discards it | Content-based stamp | M |
| Beta weights in burden | 13.0 v 4.8 ms per gene | Precompute per variant | S |
| VCF import memory | peak 498 MB for 120,000 lines, no runaway growth | none needed at this size | - |

## CI and tests

- Native module cache recompiles after every lockfile change: `scripts/native/native-abi.mjs:152` checks a hash the CI key omits. Agent saw this in 15 of 16 cache hits, about 50-65 s each. (Source)
- Quick pushes to main can cancel a waiting Build run, leaving a commit that cannot be released. (Source)
- About 55 of 59 end-to-end files never run in CI. (Source)
- Tests are not type-checked. (Agent)
- Per-file coverage floors are not enforced because `perFile: true` is missing; the global line floor is 35% v 73.7% actual. (Source for config)
- The v26 migration backfill test is `expect(true).toBe(true)`. (Source)
- Re-running all release jobs may create a second draft. (Agent, read)
- `session-revocation.test.ts` fails as root; the 20,000-iteration test in `useAnnotations.test.ts` is close to its 30 s limit under load. (Rerun)

## P3

- Raw Postgres errors reach web clients; bad input returns 500.
- Export paths, which can contain patient names, are written to the log.
- PanelApp outages look like "no panels found".
- Case-name search treats `_` and `%` as wildcards.
- A summary rebuild can miss newly imported chromosomes (narrow window).
- Fractional filter values fail on Postgres integer columns.
- Gene and ClinVar sort order depends on the Postgres locale.
- Desktop search ignores consequence terms and transcripts.
- A Postgres profile password containing `%` plus two hex digits is altered.
- Max gnomAD AF of 0 is ignored.
- Failed prefetch raises an unhandled rejection.
- Shortlist rule `chr:=:X` never matches `chrX`.
- Statistics worker errors drop genes silently.
- `VARLENS_REFERENCE_FASTA` is not checked against REF or build.
- The 3D protein sidebar hides the filter needed to get back.
- Predictor thresholds differ slightly from published calibration (agent about 90% sure, from memory).

## Cleanup

- Merge `FilterDrawer.vue` and `CohortFilterDrawer.vue`: 240 shared lines, already drifted.
- Replace the hand-written wrappers in `core-api.ts` with the domain bindings; this removes the cause of P1 #1.
- One Postgres row-coercion module; the two `toBoolean` copies accept different values.
- One "importable file" predicate and one numeric normaliser for all importers.
- About 21 of 235 `window.api` methods have no renderer caller.
- Unused: `LoginView.vue` (tests only), `CohortSummaryService.incrementalAdd/incrementalRemove`, `CLASSIFICATION_THRESHOLDS`, `getMilestones`, `buildPerfSnapshot`. Check before removing.
- `src/main/simulator` is used only by a script.
- `@types/node` is 26.x while the runtime is Node 24.
- File-size baseline has slack: `VariantRepository.ts` is 518 lines but may regrow to 758.

## Test baseline (Node 24.24.0; `.nvmrc` pins 24.15.0)

| Suite | Passed | Failed | Skipped |
|---|---|---|---|
| Desktop main and renderer | 10,056 | 1 (time limit under load; passed alone) | 389 |
| Web gate | 1,136 | 2 (root-only environment) | 0 |
| Web integration | 61 | 0 | 2 |
| Postgres-gated | 608 | 0 | 14 |

Renderer, node, web and simulator typechecks and `agent-check` passed. Lint: 0 errors, 7 warnings.

## Not covered

- The running Electron app, the Electron end-to-end suite and the desktop/web parity suite.
- Table rendering speed.
- Encrypted databases, whole-genome-size cases, packaged installers.
- OIDC login against a live provider.
- Upgrading a populated old Postgres schema.
