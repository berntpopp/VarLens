# Outcome of the 2026-12-22 audit

What became of the findings in [2026-12-22-parallel-audit.md](./2026-12-22-parallel-audit.md). Ten agents fixed them in parallel, one per area; the branches were merged into one. Nine other agents then tried to break the merged result. Further rounds did the same with the fixes that followed, and drove the web app in a browser with delayed answers.

A second round took on the list of what the first one had left: seven agents fixed it, one per area, and seven others reviewed the result.

All P1 findings are fixed, with regression tests. The P2 and P3 findings are fixed except for those under "Not fixed".

## What users will notice

**Filters and search**

- gnomAD fields take a percentage in the case view, the cohort view and the gene burden panel. The case view used to take a fraction. Saved filters keep their stored value.
- A consequence filter matches each term of `missense_variant&splice_region_variant`, so counts rise.
- A maximum gnomAD frequency of 0 is applied. It used to be ignored.
- `NOT` searches keep variants without annotation, and a quoted word is treated as the word in both views.
- Decimal fields accept `0.05` and `0,05` and refuse `1,000`. Import, Run, Save and Apply are disabled while a number is invalid.
- "De novo" needs both parents.
- The cohort view can filter by tag, annotation scope and inheritance. **All filters on a carrier must now hold in the same carrier**, INFO and SV/CNV/STR filters included, so some cohort counts fall.
- Text search: words side by side must all occur, quotes make a phrase, `NOT` works with phrases and groups. The desktop search also covers consequence terms and transcripts, as the web search does.
- Rows appear before their total. A total that takes long or fails no longer hides them.
- A preset changes only the fields it sets, and filters set by hand stay. Where two active presets limit the same field, the stricter limit counts. In the case view a preset no longer changes the annotation scope.
- A family with a member whose import has not finished is not judged by the inheritance filters that need this member. It used to give false de novo variants.
- Region and panel filters find deletions that start before the region and reach into it.
- Rows at the same position keep one order across pages and exports.
- A deleted gene panel is dropped from the filters with a message. A panel without genes says that it does not filter.

**Classification and statistics**

- Contradictory ACMG evidence gives VUS (commit `096763bb`, can be reverted alone). A single BS1 beside pathogenic evidence stays Pathogenic, which is the literal reading of the 2015 rules. **A geneticist should confirm both.**
- An existing record keeps its class until its evidence is changed.
- Stars, classes and comments have one write path. Saves of a variant reach the database in the order they were made, and an unanswered one is reported and read again. A pick or an Undo is refused if the class was changed in the meantime. A comment that was changed while it was being edited is shown next to the typed text, and the user chooses.
- Every burden p-value comes from one test, the penalised likelihood ratio. Values change, and the export has no `Burden_p_test` column.
- CNV scores use the normal copy number for the sex of the case.

**Working together in the web version**

- Changes of other users appear without reopening the case: classes, stars, comments, tags, transcripts, case data, HPO terms, groups, families, panels, gene lists, presets, and new or deleted cases. A filtered list keeps its rows and says that it may be out of date.
- Imports, burden analyses and deletions run on the server. The page can be closed and shows the result later.
- A notice says when live updates are interrupted.
- What somebody else has changed since it was shown is not overwritten or deleted unseen: classes, stars, comments, evidence, tags, case data, HPO terms, external IDs, metrics, groups, families, panels, gene lists, selected transcripts, presets and saved filter states. The database compares and writes in one step, so this also holds for changes milliseconds apart. A change that appeared less than 0.6 s before the click counts as not seen. The stored value stays, a message says so, and the next attempt works.
- "Save case state", "Restore saved state" and deleting that state work on PostgreSQL. Each of them failed since the audit trail moved to its own schema (migration 0013).
- Signing out ends the other tabs of the browser as well. A page serves only the user it was loaded for, and the server refuses its requests when another one is signed in.
- A form unlocks and keeps its text when the server does not answer its save within 10 s.

**Import and export**

- A JSON file with several samples makes one case per chosen sample.
- A cancelled import lists what was saved and what was not. On PostgreSQL a cancelled multi-file case is removed as a whole; SQLite keeps the finished files.
- Several files that all declare their genome build can be imported on the web. This used to fail.
- An overwrite that yields no variants fails and keeps the old case.
- Joined gnomAD values that differ are stored as unknown with a warning. The highest value used to be a risk for rare variants.
- ZIP archives may contain plain `.vcf` files. Ignored entries are named.
- Rows whose contig name exceeds 255 characters are skipped with a reason. Case names in the web version are limited to 255 characters.
- The desktop cohort export has every matching row. XLSX cells cut at Excel's limit say so.

**Databases**

- SQLite migrations v60 (six redundant indexes) and v61 (numbers stored as text) run on first open.
- Postgres migration 0043 locks the variant tables while it builds indexes (2.3 to 3.9 s for 434,000 rows). Alleles and gene lists of any length can be imported.
- SQLite migrations v62 (order of the cohort), v63 (end of deletions) and v64 (search index of consequence terms and transcripts) run on first open: 1.3 s for 420,000 variants.
- Postgres migrations 0044 (end of deletions) and 0045 (gene lists of any length) run at the first start of the server: 1.2 s for 434,000 variants.
- SQLite migration v65 and Postgres migration 0046 add the index of the compound-het filters: 11 ms and 3 s for 1.7 million variants. It fills in the background as soon as it has to: 18 s and 47 s for 1.7 million variants, 56 s and 158 s for 5 million, 1 to 4 s after the import of one exome. It does so in small steps, so that a save waits less than half a second. Opening another database, a password change, an encryption and quitting stop that; it goes on later. If an earlier version of the app or the server writes to the database, the index notices and is filled anew.
- Older versions cannot import, switch a transcript or confirm a genome build in a Postgres schema that was upgraded: migration 0043 replaced the keys that they name. They fail with an error and store nothing. Stop the old servers first, and update every desktop app that uses the schema.
- Postgres sorts text bytewise.
- PgBouncer needs three entries in `ignore_startup_parameters`, see `docs/postgresql-hosted-workspaces.md`.

**Desktop app**

- **Another database is opened:** nothing chosen, typed or saved for one database reaches another. Before, comments, metadata, exports and burden analyses could end up with, or use, the case that has the same number in the other database. Every call that may write names the database that the page shows, and the main process refuses it when another one is open. What still waits for an answer from the database before is stopped, and an import that stops this way names the cases to check. Typed text is saved first; if that fails, the field and the case are named and the user decides. An opening that takes long can be cancelled.
- **Files on a network drive that stops answering:** the app stays usable and can be quit. This holds for the open database and for every file that the user picks: files that are dropped or chosen, folders, ZIP archives, BED files, previews, export targets, "Show in folder" and the last folder of a file dialog. What only looks at a file ends after 2 to 20 seconds and names the file. Imports and exports wait for the drive and can be cancelled at once.
- **Changes on a drive that stops answering:** a change is either stored, or the user learns that it is not. When the app is quit or its window closed while something is not saved, it waits 5 seconds and then asks (go back, or quit anyway). It also asks while an import, export, analysis, deletion or password change is running, and says what becomes of it. A deletion, renaming or save that was reported as failed is not carried out later, unless it had already begun, and then the message says so. An older save that hangs never replaces a newer one.
- The packaged app loads its pages from `app://varlens` instead of `file://`. Display settings are moved on the first start. Settings changed after going back to an older version are not moved again.
- **Deleting a database file:** nothing can open or create that file until the deletion has ended. If its folder is not there, as on a disconnected drive, nothing is deleted and the stored key stays. Before, VarLens reported success and removed the key. Opening a database whose file is gone shows an error; it no longer creates an empty one.
- A password change writes a new copy of the database and swaps it in, so it needs free space of the size of the database.
- The 3D protein viewer works in packaged and production builds again.

**Existing data that stays damaged:** variants whose cDNA, protein change or inheritance was blanked by the old "Use" button. Load VEP again, switch the transcript and switch back.

## Not fixed

| Item | Reason |
|---|---|
| Counting CH or CH? together with a filter on an INFO field that many variants meet takes 5 to 24 s with 24 trios (5 million variants) | Each pair must be found to be counted. A rare value takes 1.4 to 7 s to count. The page is shown first, after 2 to 4 s, and without an INFO filter page and count of CH and CH? take under 1 s (index in SQLite v65 / Postgres 0046) |
| Counts of a text search are 20 to 220 ms slower on 1 million rows (PostgreSQL) | Price of finding gene lists of any length |
| A Gene Burden tab that is already open does not notice a run started in another tab | Shown after a reload |
| A region filter does not use an `end` given in a JSON file | As before; the end is computed from the reference bases |
| The last change still wins when two users set the visibility or order of a preset or switch panels on and off, and a whole case is deleted also when somebody has just changed it | Settings that are undone with one click; the deletion of a case asks first |
| Leaving a case during a slow save of its data info, coming back at once and changing the same field again gives a false "changed meanwhile" | Nothing is lost, "Replace with my value" saves it. Needs a save that takes longer than leaving and returning |
| The first page of CH? without other filters takes 3.0 s instead of 0.7 s on PostgreSQL with two genomes of 3 million variants | Its count takes 2.4 s instead of 27 s, and larger cohorts gain in both |
| On PostgreSQL the first compound-het search in the seconds after an import can take up to about 2.5 s longer than without waiting for the index | The search gives up after 3 s, and the next one is fast; SQLite gains from the wait |
| The search for a rare INFO value together with CH takes 1.4 to 3.6 s per page with 24 trios and 14 INFO fields per variant, with CH? 4 to 8 s (before: 5 to 11 s and 8 to 21 s; PostgreSQL is the slower one) | The INFO text of each carrier that comes into question has to be read once: 4.4 million for CH?. An index for each INFO field would be larger than the data |
| A panel, gene list, family or comment can be stored twice when the server stores the first save only after the second one | Rare; the records name no creator that could settle it |
| An export cut off by opening another database shows only a general error | No file is written |
| An open database on a network drive that fails with an error, instead of only being silent, can end the whole app on Linux and macOS | SQLite keeps a small helper file, `-shm`, next to the open database and has it in memory. When the drive reports an error for it, the operating system ends the program, and no program code can prevent that. What was saved before is safe. The only way out is not to use this mode of SQLite (WAL) on network drives, which makes the app wait for every save |
| Platform identity check `active \|\| allowed` | Open decisions about the login provider, #330 |
| `LoginView.vue` | Owned by #708 and #709 |

Issues #743 to #750 are done.

## Not checked

- A real network drive that goes away. The tests let the system calls for the database and for imported and exported files hang, on Linux.
- The app on Windows and macOS (CI builds the packages, nobody has used them), a real update, a real GitHub release and a live OIDC login.
- Real CNVkit, ExomeDepth, gCNV, Straglr and Manta files. The headers in the tests are synthetic.
