# Importing Data

VarLens imports annotated VCF files (`.vcf`, `.vcf.gz`) and JSON files in several layouts.

## Supported Formats

VarLens accepts several JSON formats for variant data:

- **Columnar format:** `{ "CaseName": { "header": [...], "data": [[...]] } }` — tabular data with a header row and data arrays (also supported without the case-name wrapper)
- **Object format:** `{ "metadata": {...}, "samples": { "sampleId": { "variants": [...] } } }` — structured variant objects
- **Simple format:** `{ "variants": [...] }` — flat array of variant objects

Files may be gzip-compressed (`.json.gz`) or plain (`.json`).

For detailed format specifications, see [Supported Formats](../reference/supported-formats.md).

## Importing a Single Case

1. Click the **+** button in the sidebar and select **Import File**
2. Select your variant file from the file dialog
3. Enter a case name (or accept the auto-generated name from the filename)
4. VarLens imports the data, showing progress in real-time (reading, parsing, inserting phases)

![Import menu showing import options](/screenshots/import-menu.png)

## Annotation fields

VarLens keeps **every annotation field** of an import by default, not only the columns it shows in the tables. Fields VarLens knows (gene, consequence, gnomAD AF, CADD, ClinVar, genotype, …) fill their columns; every other field is stored with the variant and can be used in filters and ranking rules as `info.<KEY>` — for example `info.REVEL:>=:0.7`.

Common evidence fields get one **canonical key** whatever their source, so the same rule works for varvis exports and for VCFs from the annotation pipeline: `REVEL`, `METARNN`, `BAYESDEL`, `ALPHAMISSENSE`, `SPLICEAI_MAX` (the highest of the four SpliceAI scores), `PANGOLIN`, `GNOMAD_POPMAX_AF`, `GNOMAD_HOM`, `LOEUF`, `LOF_OE`, `MISSENSE_Z` and `CLINVAR_REVSTAT`. Field names that are not valid keys are adjusted (`AltAF-Index` → `AltAF_Index`).

**Finding a case's fields.** Typing `info.` (or the start of a key) in the case view's filter bar lists the case's kept fields with their original source field, e.g. `info.REVEL` from `CSQ:REVEL_score`. The variant details panel shows each stored field under **Annotation fields** with its source, and the case's **Data Info** tab lists all kept fields. A key the open case does not have is flagged while you type: such a filter only matches `is:null`. Cases imported before VarLens recorded field sources show no list. In the cohort view an `info.<KEY>` filter looks at [each carrier](../features/cohort-analysis.md#filters-on-what-a-carrier-has).

**Choosing fields per import.** Step 2 of the import wizard lists the fields found in the file — for JSON with type, fill rate and sample values, for VCF including the CSQ/ANN subfields — and lets you keep, skip or rename each one. **Save as default** stores your choices.

**Defaults.** **Settings → Application preferences → Import → Import fields** sets what happens to fields without a choice (*Keep*, *Keep evidence fields only*, *Skip*) and your saved per-field choices. New imports start from these defaults.

Columnar files whose rows have a different number of values than the header are rejected with the row number, instead of importing shifted values.

## SV, CNV and STR files

VarLens reads the gene of a VCF row from the VEP `CSQ` field (`SYMBOL`) or the SnpEff `ANN` field (`Gene_Name`). Structural-variant, CNV and repeat callers write neither, so annotate their output before import:

- **SV and CNV:** run VEP on the caller's VCF as you do for SNVs. VEP annotates symbolic alleles (`<DEL>`, `<DUP>`, …) from their `SVTYPE` and `END`, and lists every gene the event overlaps. It skips events longer than 10 Mb unless you raise `--max_sv_size`:

  ```bash
  vep --input_file sv.vcf.gz --output_file sv.vep.vcf.gz --vcf --compress_output bgzip \
      --cache --offline --assembly GRCh38 --symbol --max_sv_size 50000000
  ```

- **STR:** run [Stranger](https://github.com/Clinical-Genomics/stranger) with its variant catalogue on the ExpansionHunter (or TRGT) output. Stranger adds the locus (`REPID`), its gene (`HGNCId`), the disease and the expansion status (`STR_STATUS`: `normal`, `pre_mutation`, `full_mutation`). VarLens shows the status in the STR table and gives `full_mutation` (and, less, `pre_mutation`) expansions credit in the Shortlist.

Rows that still arrive without a gene get one at import, from the gene reference bundled with VarLens and the case's genome build:

- **STR:** the gene named by the locus (`REPID`, then `VARID`, then `HGNCId`), else the gene the repeat lies in.
- **SV and CNV:** the gene the event overlaps, a protein-coding gene before any other. An event over several genes shows the first protein-coding one; annotate it with VEP to see all of them.

An annotated gene is never replaced.

## After Import

Once import completes, the case appears in the sidebar. Click it to open the variant table.

![Imported case visible in the sidebar](/screenshots/case-list.png)

## Case Metadata

Click the case name in the header bar to open the case metadata modal. Here you can view and edit case details including status, cohort assignment, HPO terms, comments, and quality metrics.

![Case metadata modal](/screenshots/case-metadata.png)

## Batch Import

For importing multiple files at once, click the **+** button in the sidebar and choose **Import Multiple Files**, **Import Folder**, or **Import ZIP Archive**. Files are processed sequentially with duplicate detection and a summary on completion.

A ZIP archive may hold the same files as a folder: `.vcf`, `.json` and `.gz` (which covers `.vcf.gz` and `.json.gz`). Other entries are ignored, and the wizard names them. Each file may be up to 128 MB unpacked, 512 MB in total; import larger files directly.

**JSON files with several samples.** The wizard lists the samples of each such file. All are selected; clear the ones you do not want, and change the case names if needed (the default is the sample name). A file with one sample is named after the file, as before. A file with more than 5,000 samples is not imported; split it first. In the web version, reading very large files for their samples stops after about 20 seconds: the wizard then names the files it did not check, and only the first sample of such a file is imported. To choose its samples, import the file on its own, or split it into one file per sample.

**Overwriting an existing case.** The new file is imported completely before the old case is removed. A file that yields no variants (header only, no genotypes, wrong sample) never replaces a case: the import of that file fails, says why, and the old case stays as it is.

An overwrite deletes the old case with everything recorded for it:

- its own ACMG classifications, stars and comments, its tags and its transcript choices
- case details, data notes, HPO terms, metrics, external IDs and case comments
- its active gene panels, and its membership in cohort groups and families / analysis groups

Global classifications, stars and comments belong to the variant, not to a case, and stay.

**Rows that were left out.** The summary warns when rows of a file were skipped, with the count and the reasons, and when a new case ended up without variants. A VCF row without a `GT` genotype is skipped, because VarLens cannot tell whether the sample carries the variant (SV, CNV and STR rows are kept).

## Genome Build

Every case is stored with the genome build (GRCh38 or GRCh37) its coordinates use. VarLens suggests the build and you confirm it:

- **Contig lengths** in the VCF header (`##contig=<ID=chr1,length=…>`) decide the build. It is pre-selected, and the line under the choice says why.
- **Header tags** (the reference path, VEP cache, SnpEff database) only suggest a build. Click it to confirm.
- If the header names no build or points to more than one, choose the build yourself before importing.
- A case of several VCF files holds one build. Files of different builds must be imported as separate cases.
- In a batch, each VCF keeps the build its header names. JSON files carry no build: choose the **Build for files without one**. A file whose header points to more than one build is not imported; import it on its own.
- T2T-CHM13 files are recognised but cannot be imported yet.

## Tips

- Large files (>100,000 variants) may take a few minutes to import
- Import progress shows the current phase (reading, parsing, inserting) and variant count
- If the files are on a network drive that stops answering, the import waits for it. You can go on working, or cancel the import
- You can cancel an import in progress without losing previously imported data. The summary then names the cases that were imported and the samples or files that were not
- In the web version, an import runs on the server: it goes on when you reload or close the page. The background tasks list shows whether it is still running and how it ended
