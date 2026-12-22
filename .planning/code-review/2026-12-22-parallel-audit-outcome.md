# Outcome of the 2026-12-22 audit

What became of the findings in [2026-12-22-parallel-audit.md](./2026-12-22-parallel-audit.md). Ten agents fixed them in parallel, one per area; the branches were merged into one. Nine other agents then tried to break the merged result. Further rounds did the same with the fixes that followed, and drove the web app in a browser with delayed answers.

All P1 findings are fixed, with regression tests. The P2 and P3 findings are fixed except for those under "Not fixed".

## What users will notice

**Filters and search**

- gnomAD fields take a percentage in the case view, the cohort view and the gene burden panel. The case view used to take a fraction. Saved filters keep their stored value.
- A consequence filter matches each term of `missense_variant&splice_region_variant`, so counts rise.
- A maximum gnomAD frequency of 0 is applied. It used to be ignored.
- `NOT` searches keep variants without annotation, and a quoted word is treated as the word in both views.
- Decimal fields accept `0.05` and `0,05` and refuse `1,000`. Import, Run, Save and Apply are disabled while a number is invalid.
- "De novo" needs both parents.
- A deleted gene panel is dropped from the filters with a message. A panel without genes says that it does not filter.

**Classification and statistics**

- Contradictory ACMG evidence gives VUS (commit `096763bb`, can be reverted alone). A single BS1 beside pathogenic evidence stays Pathogenic, which is the literal reading of the 2015 rules. **A geneticist should confirm both.**
- An existing record keeps its class until its evidence is changed.
- Stars, classes and comments have one write path. Saves of a variant reach the database in the order they were made, and an unanswered one is reported and read again. A pick or an Undo is refused if the class was changed in the meantime. A comment that was changed while it was being edited is shown next to the typed text, and the user chooses.
- Every burden p-value comes from one test, the penalised likelihood ratio. Values change, and the export has no `Burden_p_test` column.
- CNV scores use the normal copy number for the sex of the case.

**Import and export**

- An overwrite that yields no variants fails and keeps the old case.
- Joined gnomAD values that differ are stored as unknown with a warning. The highest value used to be a risk for rare variants.
- ZIP archives may contain plain `.vcf` files. Ignored entries are named.
- Rows whose contig name exceeds 255 characters are skipped with a reason. Case names in the web version are limited to 255 characters.
- The desktop cohort export has every matching row. XLSX cells cut at Excel's limit say so.

**Databases**

- SQLite migrations v60 (six redundant indexes) and v61 (numbers stored as text) run on first open.
- Postgres migration 0043 locks the variant tables while it builds indexes (2.3 to 3.9 s for 434,000 rows). Alleles of any length can be imported, and gene lists up to about 0.9 MB of text.
- Postgres sorts text bytewise.
- PgBouncer needs three entries in `ignore_startup_parameters`, see `docs/postgresql-hosted-workspaces.md`.

**Existing data that stays damaged:** variants whose cDNA, protein change or inheritance was blanked by the old "Use" button. Load VEP again, switch the transcript and switch back.

## Not fixed

| Item | Reason |
|---|---|
| The web `import:start` request stays open for the whole import | Needs a registry of running imports |
| Burden analysis holds all genes in memory (650-700 MB in a large synthetic test) | Needs a different data flow |
| A JSON file with several samples imports the first one | Now says which samples were not read; importing all is a feature |
| Cohort view has no tag, scope or inheritance filter | Feature |
| Desktop text search does not cover consequence terms and transcripts | Documented; needs a new search index |
| `NOT` with a phrase of several words | Needs a parser change; use one word per `NOT` |
| Another user's class, star or comment appears only when the case is reopened | The web server announces annotation changes only to the same user. Nothing is overwritten: a pick or an Undo reads the row first |
| A class picked before the annotations have loaded can replace one that was not shown | Older, narrow window |
| The candidate compound-het filter without any other filter takes 180 instead of 122 ms on 72,000 rows (Postgres) | Price of the bounded index; with an impact filter it is about twice as fast |
| Fewer frequencies than alleles in a VCF (breaks the format) | Stored as unknown without a warning |
| About 20 `window.api` methods without a caller, `LoginView.vue` | Part of the public contract, or owned by #708 and #709 |
| Platform identity check `active \|\| allowed` | Owned by #330 |
| #743 to #750 | Already tracked, not part of the audit |

## Not checked

- Installers for Windows and macOS, a real update, a real GitHub release and a live OIDC login.
- Real CNVkit, ExomeDepth, gCNV, Straglr and Manta files. The headers in the tests are synthetic.
