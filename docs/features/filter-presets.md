# Filter Presets

Filter presets let you save and reuse combinations of filters. VarLens ships with built-in presets for common clinical workflows, and you can create your own.

## Preset Bar

![Preset bar with active and inactive presets](/screenshots/filter-preset-bar.png)

The preset bar appears below the toolbar. Click a preset chip to toggle it on or off:

- **Active** presets are filled with the primary color
- **Inactive** presets have an outlined border
- Multiple presets can be active at once (their filters combine with AND logic, see below)
- Hover over a preset to see its description

A preset changes only the fields it sets. It replaces what you had chosen in such a field, and turning it off clears the field, or leaves it to another active preset that sets it. Every other filter you set by hand stays, whichever presets you turn on or off.

When several active presets set the same field:

- **Limits** — the strictest one counts: the lowest maximum (gnomAD AF, internal AF, number of cases) and the highest minimum (CADD, carriers, de novo quality). gnomAD AF ≤ 0.001% together with gnomAD AF ≤ 1% shows variants with AF ≤ 0.001%.
- **Lists** (impact, consequence, ClinVar, ACMG, tags, inheritance) are joined: a preset with Impact HIGH and one with Impact MODERATE show variants with either.
- **Annotation scope and family** — neither value is stricter, so the preset further right in the bar decides.

If you change such a field by hand, every active preset that sets it is turned off. The other filters of these presets stay on as if you had set them.

## Built-in Presets

These presets ship with VarLens and cover common filtering needs:

| Preset | Filter | Use case |
|--------|--------|----------|
| **Rare known pathogenic** | gnomAD AF ≤ 1% + ClinVar Pathogenic/LP | Known rare pathogenic variants |
| **Rare loss-of-function** | gnomAD AF ≤ 1% + Impact HIGH | Rare stop, frameshift and splice-site variants |
| **Rare protein-altering** | gnomAD AF ≤ 1% + Impact HIGH or MODERATE | Broader rare coding filter, missense included |
| **Ultra-rare loss-of-function** | gnomAD AF ≤ 0.001% + Impact HIGH | Near-absent LoF variants |
| **Known pathogenic** | ClinVar = Pathogenic or Likely pathogenic | Known pathogenic variants at any frequency |
| **Loss-of-function** | Impact = HIGH | LoF variants at any frequency |
| **Rare in population** | gnomAD AF ≤ 1% or not in gnomAD | Standard rare variant threshold |
| **Predicted deleterious** | CADD Phred ≥ 20 | Strongly predicted deleterious |
| **Rare, not recurrent** | gnomAD AF ≤ 1% + seen in at most 3 cases | Rare variants that do not recur in your own database. The count includes the open case. |

Each preset is named after the clinical question it answers. Built-in presets cannot be deleted, but you can hide them from the preset bar.

## Saving a Preset

When you have filters active, the **Save** button appears in the preset bar:

![Save preset dialog](/screenshots/filter-preset-save.png)

1. Click **Save**
2. Enter a name (required) and description (optional)
3. Click **Save** — your current filter state is stored as a new preset

Your preset appears in the preset bar and persists across sessions (stored in the database).

A preset stores the filters of the drawer except the text search, the gene, the gene panels and the column filters (SV, CNV and STR fields included). It works in case view and in cohort view:

- **Tags, annotations and inheritance** mean in cohort view that [at least one carrier](./cohort-analysis.md#filters-on-what-a-carrier-has) meets them.
- **Annotation scope** is stored together with a star, comment or ACMG filter, and cohort view uses it while the preset is on. In case view the scope also decides where a new star, comment or class is saved, so a preset never changes it there: your scope stays, and VarLens tells you when the preset was saved with another one.
- **Family** — a preset saved in case view stores no family: it uses the family of the open case, and any family in cohort view. If the open case has no family, a preset with a segregation mode is not applied and VarLens says so. A preset saved in cohort view with a selected family uses that family in cohort view.

A preset saved by an earlier version may lack its tag and inheritance filters. Save it again to add them.

## Managing Presets

Click the **gear icon** in the preset bar to open the manage dialog:

![Manage presets dialog](/screenshots/filter-preset-manage.png)

From here you can:

- **Toggle visibility** — hide/show presets in the toolbar bar (eye icon)
- **Delete** user-created presets (trash icon)
- Built-in presets show a lock icon and cannot be deleted

## Using Presets in the Search Bar

You can also activate presets from the [DSL search bar](./filtering.md#preset-references) by typing `@` followed by the preset name:

```
@rare_known_pathogenic
```

The autocomplete dropdown shows available presets when you type `@`. The preset key is the name in lowercase with spaces turned into underscores; hyphens stay (`@ultra-rare_loss-of-function`). A name with any other character, such as the comma in "Rare, not recurrent", cannot be typed as a reference; use its chip in the preset bar instead.
