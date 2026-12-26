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

The result lists the genes by p-value, and genes with the same p-value by name.

In the web version an analysis continues when you reload or close the page. When you open Gene Burden again, VarLens shows the running analysis, or its result for about ten minutes after it ended, together with the settings it used. **Cancel** stops it, in every tab.

When you change the form while a result is on screen, VarLens says that the result belongs to other settings and lists the settings it used.

The burden test uses variants on chromosomes 1-22. All selected cases must have the same genome build. Your filters choose the variants; VarLens then reads every stored call of the selected cases at those variants, so a filter cannot hide a carrier.

A variant is left out for a gene when a selected sample has no usable call there: a no-call (`./.`), or two stored calls that disagree (`0/1` and `1/1`). The result table shows how many variants were used and how many were left out, with the reason. Variants on chrX, chrY and MT are not tested; the result says how many of your qualifying variants that concerns. Variants are weighted by their minor allele frequency among the tested samples.

### Choosing variants and genes

- The **HIGH**, **MOD** and **LOW** chips select variants by the impact level stored with them.
- The **consequence** selection selects variants by consequence term, such as `missense_variant`. It is separate from the chips: when you use both, a variant has to match both.
- **Gene symbols** in the list are found regardless of upper and lower case. Genes on the list without a stored variant in the selected cases are named in the warnings of the result.

### How the burden p-value is calculated

The burden test is a logistic regression with **Firth's correction**, for every gene. The p-value is the **penalised likelihood-ratio test**, the default of `logistf` in R. It also works when carriers occur in only one group, where a standard logistic regression has no solution. All genes share one method, so their p-values can be ranked and corrected together. The export states the method in its first lines.

Beta and its standard error come from the same regression. Do not calculate a p-value or an interval from them: for genes with few carriers, beta ± 1.96 × SE can include 0 although the p-value is small.

A covariate that cannot contribute is left out of the regression: one that has the same value in every tested sample (for example sex when all samples are female), or one that the other covariates determine. The result names it in one warning.

A gene whose tests fail stays in the result with a warning and without p-values. Genes without a p-value for the primary test have no q-value and do not count as tests in the FDR correction; the result says how many genes were counted.

### Missing data

Samples without a stored call are treated as reference. Use data called and filtered the same way for both groups.

## Filtering

Cohort view supports the same filters as case view, plus carrier count thresholds.

### Filters on what a carrier has

A cohort row is one variant over all cases, but tags, annotations and inheritance belong to a case. For these filters a variant is shown when **at least one carrier meets all of them together**:

- **Tags** — the carrier has one of the selected tags on this variant. Several tags combine with OR, as in case view.
- **Star, Comment, ACMG** — with the scope **All** (the default here) the annotation can be the carrier's own or a global one. With **Carrier** only the annotation made in the carrier's own case counts.
- **Inheritance** — the carrier has the variant with one of the selected [inheritance modes](./filtering.md#inheritance). Several modes combine with OR.
- **`info.<KEY>` and the SV, CNV and STR column filters** — the carrier's own values.

Example: with the tag *Candidate* and **DN**, a variant is shown when it is de novo in a case that has it tagged *Candidate*. A variant tagged in one case and de novo in another is not shown.

A case whose genotype is uncalled (`./.`) is not a carrier, so its tags and annotations do not count here.

The segregation modes (DN, AR, AD, CH, XLR, XLD) need a family:

- They are judged for the proband and the affected siblings of an analysis group. A parent, an unaffected sibling or any other relative never matches.
- With **Any family** each family is judged on its own. Select a family to look at that one only.
- A carrier without a family never matches. DN needs both parents, as in case view.
- A family with a member that is not completely imported [is not judged](./filtering.md#inheritance) by the modes that read this member. The filter panel lists these families.

HOM, HET, X_HEMI and CH? read the genotypes of a single case and need no family. For CH and CH? the second variant must be in the same case and pass the other filters too.

**The carrier count, the het and hom counts and the carrier frequency of a row always describe all carriers**, not only those that meet these filters.

On a large cohort some inheritance filters take seconds. Measured with 8 trios, 1.7 million stored variants and half a million different ones:

| Filter | Desktop: page, then count | VarLens Web: page, then count |
| --- | --- | --- |
| CH | 0.4 s, 0.3 s | 0.5 s, 0.3 s |
| CH? | 0.5 s, 0.3 s | 0.6 s, 0.4 s |
| DN | 2 s, 2 s | 1 s, counted with the page |
| DN, AR, CH and XLR together | 3.5 s, 3 s | 0.4 s, 3 s |

With 24 trios and 5 million stored variants, CH and CH? take 1 to 2 seconds. Together with a filter on an INFO field of the VCF, the page takes about 1 second with 8 trios and 2 to 7 seconds with 24; a value that few variants have takes longest. The count takes 1.5 to 4 seconds and 4 to 14 seconds. Both read that text for every carrier that they check.

CH and CH? use an index that VarLens builds in the background, without waiting for a search. It starts within seconds after a database is opened, a case is imported or deleted, or a family is changed. You can go on working meanwhile.

- **The first time**, and after the cohort summary was rebuilt, everything is indexed. For 1.7 million stored variants that takes about 20 seconds on the desktop and 50 seconds in VarLens Web; for 5 million, 1 minute and 3 minutes.
- **After an import, a deletion or a change to a family**, only what changed is indexed. One more exome in a cohort of 8 or 24 trios takes 1 to 4 seconds. A deletion or a changed family takes 2 to 3 seconds with 8 trios and 5 to 11 seconds with 24.

If you close the database meanwhile, the index goes on from there the next time. A CH or CH? search waits up to 3 seconds if little is left to index. Otherwise it reads the variants themselves at once: the result is the same, but it takes longer.

With DN, CH, CH? or AD the next page is read only when you open it. The rows are shown as soon as they are there; the count follows. If counting fails, the table shows **Count not available** and keeps its rows. VarLens Web stops a query after 30 seconds unless `VARLENS_PG_STATEMENT_TIMEOUT_MS` sets another limit.
