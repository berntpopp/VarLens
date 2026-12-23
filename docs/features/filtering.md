# Filtering

VarLens provides a layered filtering system — from one-click presets to a structured query language — so you can narrow down variants at whatever level of detail you need.

![Filter toolbar with active filters](/screenshots/filter-toolbar.png)

## Quick Filters (Toolbar)

The toolbar above the variant table provides instant-access filters:

| Control | What it does |
|---------|-------------|
| **Search bar** | Free-text search (gene, position, HGVS) or [DSL expressions](#dsl-search-bar) |
| **Case / All** | Annotation filters read the annotations of the current case only, or global ones too. In cohort view: [**Carrier / All**](./cohort-analysis.md#filters-on-what-a-carrier-has), in the filter drawer |
| **Star / Comment** | Show only starred or commented variants |
| **ACMG chips** | Filter by classification (P, LP, VUS, LB, B) |
| **Tags** | Filter by assigned tags |

The **result count** chip shows how many variants pass your filters (e.g., `12 / 245`). It pulses briefly when the count changes.

The rows appear first and the count follows: until then the chip shows **Counting…**. If the count fails or takes too long, it shows **Count not available**; the rows, paging and export still work.

### Active Filter Bar

When filters are active, a bar appears below the toolbar showing each filter as a removable chip:

- Click the **×** on any chip to remove that filter
- Click **Clear all** to reset everything

## Filter Drawer

Click **Filters** or press `Ctrl+Shift+F` to open the drawer. Filters are grouped into sections:

![Filter drawer with section headers and value previews](/screenshots/filter-drawer-sections.png)

### Variant Properties

- **Search** — Gene symbol, impact, consequence terms, transcript, OMIM number, HGVS (`c.` / `p.`) and coordinates ([what it covers](#plain-text-search))
- **Gene** — Autocomplete by gene symbol
- **Impact** — Toggle HIGH / MODERATE / LOW impact chips, or pick any stored level (such as MODIFIER) in the list below them. Both choices apply together.
- **Consequence** — Grouped multi-select (Truncating, Missense, Splice, etc.). A variant with several terms (`missense_variant&splice_region_variant`) matches each of them. Terms of the open data that belong to no group are listed under **Other**. If the data has more than 50 different values, **Other** lists the known VEP and SnpEff terms instead.
- **ClinVar** — Grouped multi-select (Pathogenic, VUS, Benign, etc.)

### Population & Scores

- **Frequency** — Maximum gnomAD allele frequency (presets: ≤ 1%, ≤ 0.1%, ≤ 0.01%) or your own value. The field is in **percent**: type `0.5` for 0.5%, which is `0.005` in the gnomAD AF column. `0` keeps only variants without an allele in gnomAD.
- **CADD** — Minimum CADD Phred score (presets: ≥ 10, ≥ 15, ≥ 20, ≥ 25) with custom input, up to 60
- **Seen in at most N cases** — Keeps variants carried by at most N cases in the database (including the current case). In the cohort view, it can be combined with a minimum carrier count.
- **Carrier frequency** — Maximum share of the cases in the database that carry the variant, in percent. `0` is not accepted, because every variant has at least one carrier.

Number fields take a decimal point or a decimal comma (`0.05` or `0,05`), whatever the language of your system. Do not type thousands separators: `1,000` could mean 1000 or 1, so the field shows an error and says which value the filter still uses: the one from before your edit. In fields for whole numbers, such as a position or a number of carriers, the same goes for `1.000`. Import, Run and Save wait until every number is clear.

Numeric filters are **NULL-inclusive** by default: variants without annotation data (e.g., novel variants with no gnomAD entry) pass through frequency and CADD filters.

### Inheritance

Genotype modes need no family; segregation modes need an analysis group with a father and a mother. In cohort view a variant is shown when [at least one carrier](./cohort-analysis.md#filters-on-what-a-carrier-has) has it with a selected mode. Hover or focus a chip to read what it selects. All of them read the stored genotype calls only:

- **HOM / HET** — `1/1`, or one copy (`0/1`), including [assumed het](./cohort-analysis.md#partly-missing-genotypes) calls (`1/.`, `./1`).
- **X_HEMI** — on chrX, a haploid call (`1`), or `1/1` unless the sex of the case is female (a female `1/1` is homozygous). A case of unknown, other or unset sex keeps `1/1`. Pseudoautosomal regions are not told apart.
- **CH?** (candidate compound het) — het variants in a gene with at least two different ones. The filter does not use phase. With **Consider phased variants** on, the [Shortlist](./shortlist.md) labels a pair from a phased VCF (one shared `PS` phase set) as *confirmed in trans* or *in cis*. A cis pair is labelled, not removed. A phased genotype without a `PS` value is not read as phased across the chromosome, so its pair stays *possible*.
- **DN** (de novo) — het or haploid (`1`) in the proband, or `1/1` on chrX when the sex of the case is recorded as male (a caller that writes male chrX as diploid; with the sex unknown, other or unset such a call is not found), and neither parent has a call at the variant other than reference. A parent without a row counts as a non-carrier, because reference and uncovered sites are not stored; check parental coverage before reporting. A parent with an uncalled genotype (`./.`) withholds the variant. The analysis group needs both a father and a mother: with only one of them, or none, DN returns no variants, because an inherited variant could not be told from a de novo one. The filter panel then names the missing parent, and DN cannot be selected.
- **AR** — a strict carrier-parents screen on the autosomes (chrX, chrY and chrM are left out): homozygous (`1/1`) in the proband, and every parent in the analysis group is a het carrier (including assumed het calls). A parent with several rows at the variant is read once, by the call with the most copies. A parent with a reference or homozygous call withholds the variant. So does a parent without a row: such a parent is treated as reference, because reference and uncovered sites are not stored (the same convention as DN), so check parental coverage. A parent with only uncalled genotypes (`./.`) does not withhold the variant, and a parent missing from the group is not checked. For an affected homozygous parent, uniparental disomy or a deletion, use **HOM**.
- **CH** (compound het, one from each parent) — het variants of one gene of which one comes from the father and one from the mother: one parent carries the variant and the other has a reference call or no row. Variants that both parents carry, or with an uncalled parent, are left out, because their phase is not established.

A segregation mode does not judge a family while a member that it reads is incomplete: the case is being imported or deleted, or its import failed. The variants still missing would otherwise count as absent, and an inherited variant would look de novo. DN, AR and CH read the parents; XLR reads the mother and an unaffected father; AD and XLD read every other member with a known affected status. The mode finds no variants in such a family, and the filter panel names the family and the member. When the case is complete, a notice below the table offers to refresh it.

### Annotations

- **Tags** — Filter by assigned tags
- **Star / Comment** — Toggle starred or commented variants
- **ACMG** — Filter by ACMG classification

::: tip Collapsed Previews
When a filter panel is collapsed, its current value appears on the right (e.g., "≤ 1.00%" next to Frequency). This lets you see all active filters at a glance.
:::

## Per-Column Filters

Each column header has a filter icon. Click it to open a type-aware filter popup:

### Numeric Columns (CADD, gnomAD AF, Quality)

![Numeric per-column filter with operator and presets](/screenshots/filter-column-numeric.png)

- Choose an operator (`<`, `>`, `<=`, `>=`, `=`, `!=`)
- Enter a value or click a preset. gnomAD AF is a fraction here, as in the column (`0.01` is 1%).
- Clear the field and click **Apply** to remove the filter; `0` is a value
- Toggle "Include missing values" for NULL-inclusive behavior
- The data range in the current case is shown at the bottom

### Categorical Columns (Impact, ClinVar, Consequence)

![Categorical per-column filter with checkboxes](/screenshots/filter-column-categorical.png)

- Search within available values
- Check/uncheck individual values (with counts)
- Use "Select All" / "Clear" for bulk operations

### Text Columns (Gene, cDNA, Protein)

- Type any part of the value, in upper or lower case, and press Enter or click **Apply**
- Columns with up to 50 different values also suggest them while you type

## DSL Search Bar

For power users, the search bar supports a structured filter language:

![DSL autocomplete showing operator suggestions](/screenshots/filter-dsl-autocomplete.png)

### Syntax

```
column:operator:value
```

**Examples:**

| Expression | Meaning |
|-----------|---------|
| `gnomad_af:<:0.01` | AF less than 1% |
| `cadd:>=:20` | CADD at least 20 |
| `gene:=:BRCA1` | Exact gene match |
| `func:~:missense` | Consequence contains "missense" |
| `impact:=:HIGH` | Impact is HIGH |

### Operators

| Operator | Name | Column types |
|----------|------|-------------|
| `=` | Equals | All |
| `!=` | Not equals | All |
| `<` `>` `<=` `>=` | Comparisons | Numeric |
| `~` | Contains | Text, Categorical |

When a variant has several consequence terms (for example `stop_gained&splice_region_variant`), `func:=:` in the search bar matches any of them, while a rule of a [custom ranking](./shortlist.md#evidence-ranking-beta) compares only the most severe one.

### Custom VCF INFO Fields

INFO fields without a dedicated column are kept with each variant and can be filtered as `info.<KEY>` (the key is case-sensitive, as in the VCF header):

```
info.DP:>=:20
info.CALLER:=:deepvariant
info.SOMATIC:is:notnull
```

- `<` `>` `<=` `>=` compare numbers only; rows whose value is text, a list, a flag or missing never match.
- `=` matches the exact stored text, or a numerically equal value (`info.DP:=:0` matches `0` and `0.0`).
- `is:null` matches variants where the key is absent or holds the VCF missing value `.`; `info.DP:=:"."` matches only the explicit `.`.
- A flag counts as present (`is:notnull`).
- List values (`Number` other than 1, e.g. `1,2`) cannot be filtered yet.
- In the cohort view a variant matches when one carrier meets all INFO filters, see [Filters on what a carrier has](./cohort-analysis.md#filters-on-what-a-carrier-has).
- Always write the operator explicitly (`info.DP:=:20`, not `info.DP:20`).

### Combining Filters

Use `AND` or `OR` between expressions:

```
gnomad_af:<:0.01 AND cadd:>=:20
```

Use parentheses to group OR conditions:

```
(gene:=:BRCA1 OR gene:=:TP53) AND gnomad_af:<:0.01
```

::: warning
Mixing `AND` and `OR` without parentheses is not allowed — VarLens will ask you to add parentheses to clarify your intent.
:::

### Autocomplete

The search bar offers context-aware suggestions as you type:

1. **Column names** — type a few letters to see matching columns
2. **Operators** — after `column:`, valid operators for that column type appear
3. **Values** — after `column:op:`, common values are suggested (e.g., AF thresholds)
4. **Combinators** — after a complete expression, `AND` / `OR` are suggested

### Preset References

Type `@` followed by a preset name to apply a saved preset directly from the search bar:

```
@rare_known_pathogenic
```

### Plain Text Search

If your input doesn't contain a filter expression, it is searched as text. The case view and the cohort view search the gene symbol, impact (HIGH, MODERATE, …), consequence terms, transcript, OMIM number, HGVS notation and position. The case view also searches the event and mate names of structural variants, and the names, units and disease of repeats. Upper and lower case are the same.

- `BRCA1` — search by gene symbol
- `missense` or `splice_region_variant` — consequence terms
- `NM_007294.4` — a transcript
- `c.5123C>T` — HGVS cDNA notation
- `p.Ala1708Glu` — HGVS protein notation
- `NM_007294.4(BRCA1):c.5123C>T` — transcript, gene and change together
- `chr17:43045712` — a position

Combine words with `AND`, `OR` and `NOT` in capitals, and with parentheses:

- `BRCA1 AND HIGH` — both must be found
- `BRCA1 missense` — the same: words side by side must all be found, in any of the searched fields
- `"splice region"` — a phrase in quotes: these words one after the other in one field. Typographic quotes (`„splice region“`, `«splice region»`) work too, and quotes around a single word change nothing
- `NOT TTN` — everything except TTN; variants without a gene annotation stay in the result
- `NOT "missense variant"` — everything without this phrase
- `NOT missense variant` — everything that does not have both words
- `HIGH AND NOT (TTN OR "splice region")` — `NOT` before a group

`NOT` binds tighter than `AND`, and `AND` tighter than `OR`. Text that is no complete expression, such as `BRCA1 AND`, is searched as plain words.

The two views differ in where a word may start. The case view finds the beginning of a word: `BRCA` finds BRCA1, and `RCA1` does not. The cohort view finds the text anywhere: `RCA1` finds BRCA1 there.

## Empty State

When filters produce no matching variants, VarLens shows a clear message with a button to reset all filters:

![Empty state when no variants match](/screenshots/filter-empty-state.png)

## See Also

- [Filter Presets](./filter-presets.md) — save and reuse filter combinations
- [Keyboard Shortcuts](../reference/keyboard-shortcuts.md) — filter-related shortcuts
