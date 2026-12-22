# Cohort Analysis

VarLens supports aggregating variants across multiple cases for cohort-level analysis.

![Cohort view showing aggregated variant data across cases](/screenshots/cohort-view.png)

## Switching to Cohort Mode

Use the mode toggle in the toolbar to switch between Case and Cohort views. Cohort mode aggregates all imported cases into a single table view.

## Cohort Table

The cohort table shows:

- **Carrier count** — Number of cases carrying each variant
- **Het / Hom** — Carriers that are heterozygous (`0/1`) and homozygous (`1/1`) for the variant. Het includes [assumed het](#partly-missing-genotypes) calls (`1/.`, `./1`). Carriers that are neither — a hemizygous call (`1`) or a genotype without a called zygosity — are shown as "other".
- **Affected carriers** — Carriers with affected status
- All standard variant columns (gene, consequence, scores, etc.)

### Partly missing genotypes

A genotype such as `1/.` or `./1` has one called copy of the variant and a missing other allele. VarLens shows it as **assumed het**, because the stored call can have two origins that it cannot tell apart:

- **A multi-allelic site.** VarLens stores one row per alternate allele. A sample with two different alternate alleles at one position (`1/2` in the VCF) gets one row per allele, each with the other allele written as missing. Here the sample has exactly one copy of each allele.
- **A half-call in the source file.** The variant caller, or a tool that split or merged the VCF, wrote `./1` itself. The other allele is unknown; it could be the reference, another allele, or the same variant.

In both cases VarLens counts the sample as a heterozygous carrier with **one copy**: in the Het column, in the heterozygous, compound-het and de novo filters, and in gene burden tests. For a genuine half-call, one copy is a **lower bound** — the sample may be homozygous. The carrier list shows the stored call next to the label (`assumed het (1/.)`) so you can check the source VCF where it matters.

## Gene Burden Analysis

VarLens includes gene burden testing to identify genes with statistically significant variant enrichment:

- **Fisher's exact test** — p-value, odds ratio, and 95% confidence interval
- **Logistic burden test** — p-value and beta coefficient
- **FDR-adjusted q-values** (Benjamini-Hochberg) over all genes that have a p-value for the primary test
- **Volcano plot and Manhattan plot** visualizations of results


The burden test uses variants on chromosomes 1-22. All selected cases must have the same genome build. Your filters choose the variants; VarLens then reads every stored call of the selected cases at those variants, so a filter cannot hide a carrier.

A variant is left out for a gene when a selected sample has no usable call there: a no-call (`./.`), or two stored calls that disagree (`0/1` and `1/1`). The result table shows how many variants were used and how many were left out, with the reason. Variants on chrX, chrY and MT are not tested; the result says how many of your qualifying variants that concerns. Variants are weighted by their minor allele frequency among the tested samples.

### Choosing variants and genes

- The **HIGH**, **MOD** and **LOW** chips select variants by the impact level stored with them.
- The **consequence** selection selects variants by consequence term, such as `missense_variant`. It is separate from the chips: when you use both, a variant has to match both.
- **Gene symbols** in the list are found regardless of upper and lower case. Genes on the list without a stored variant in the selected cases are named in the warnings of the result.

### How the burden p-value is calculated

The logistic burden test normally uses a standard logistic regression and reports the **Wald test**. When carriers occur in only one group, or nearly so, that regression has no finite solution. VarLens then uses a **Firth-corrected** regression and reports the **penalised likelihood-ratio test**, the same test as `logistf` in R. A warning icon marks these p-values, and the column `Burden_p_test` of the export names the test for every gene. Beta and its standard error always come from the regression that was used. The confidence interval of a Firth result is not part of the table, because an interval built from the standard error can disagree with the likelihood-ratio p-value.

A covariate that cannot contribute is left out of the regression: one that has the same value in every tested sample (for example sex when all samples are female), or one that the other covariates determine. The result names it in one warning.

A gene whose tests fail stays in the result with a warning and without p-values. Genes without a p-value for the primary test have no q-value and do not count as tests in the FDR correction; the result says how many genes were counted.

### Missing data

Samples without a stored call are treated as reference. Use data called and filtered the same way for both groups.

## Filtering

Cohort view supports the same filters as case view, plus carrier count thresholds. The tag, annotation scope and inheritance filters are available in case view only.
