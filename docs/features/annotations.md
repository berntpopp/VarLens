# Annotations

VarLens provides several annotation tools to document your variant analysis findings.

![Annotation features: stars, ACMG classification, and comments](/screenshots/annotations.png)

## Stars

Click the star icon in the annotations column to mark important variants. Starred variants can be filtered using the "Starred only" toggle in the filter toolbar.

Stars exist at two levels:
- **Per-case stars** — Specific to the current case
- **Global stars** — Apply to the variant across all cases of the same genome build (indicated by a ring)

## ACMG Classification

![ACMG evidence editor with criteria selection](/screenshots/acmg-classification.png)

Classify variants using the ACMG/AMP framework:

1. **Quick classify** — Click P, LP, VUS, LB, or B chips for a fast classification
2. **Evidence editor** — Open the detailed editor to select specific ACMG evidence codes (PVS1, PS1-PS4, PM1-PM6, PP1-PP5, BA1, BS1-BS4, BP1-BP7) and add notes

The class comes from the combination rules of the ACMG/AMP 2015 guideline (Richards et al. 2015, Table 5), for example PVS1 with one strong criterion is Pathogenic. The editor also shows the points of the ClinGen Bayesian point system for the same criteria. The points are for orientation only and do not set the class, so the two can disagree.

When the selected criteria meet both a pathogenic and a benign rule, the evidence is contradictory and the class is Uncertain significance, as the guideline says. A single strong or supporting benign criterion meets no benign rule, so it does not change a pathogenic class by itself. BA1 is stand-alone: with BA1 the class is Benign whatever else is selected. If you judge the evidence differently, use an override.

A class that is already saved never changes by itself, and editing only the note keeps it. If the current rules give another class for its criteria (for example because the evidence now counts as contradictory), the editor names both classes. The saved class changes only when you change a criterion or its strength, set an override, or choose the class the criteria give. Before you apply such a change, the editor shows the saved class and the class that will replace it.

**Undo** after a change restores the previous class and evidence, also where the current rules would give another class. A class that is kept or restored in this way is saved with an automatic reason saying that it was not reassessed; the reason appears in the activity log and in exports. It holds for that class only: to set any other class against the evidence, also in bulk, give your own reason in the editor.

Classifications can exist at both per-case and global levels.

**Override** sets a class other than the one the evidence gives. An override is saved only with a reason, which is shown in the editor and in the activity log.

Global classifications, stars and comments belong to one genome build: a GRCh37 and a GRCh38 case at the same coordinates do not share them.

Case and cohort exports (CSV and XLSX) include the ACMG class, its evidence points and the override reason, plus the comments. A case export uses the case's own classification and has a Case Comment and a Global Comment column; a cohort export uses the global classification and comment.

### Auto-Suggest

The evidence editor can auto-suggest applicable criteria based on:
- gnomAD allele frequency: BA1 above 5 %, BS1 from 1 %, PM2 below 0.001 %
- Protein predictors: PP3 for CADD ≥ 25.3 or REVEL ≥ 0.7, BP4 for CADD < 15 or REVEL ≤ 0.29
- SpliceAI: PP3 for a score ≥ 0.2; a score above 0.1 prevents BP4

PP3 and BP4 are never suggested together. When CADD and REVEL disagree, neither is suggested, unless SpliceAI predicts a splicing effect (PP3). ClinVar is shown but does not suggest criteria: ClinGen retired PP5 and BP6.

A suggestion is a starting point. Do not count PP3 for a splicing effect that you already count as PVS1.

## Comments

![Comment dialog for adding variant notes](/screenshots/comment-dialog.png)

Add free-text comments to document your reasoning:

- **Global comments** — Visible across all cases of the same genome build containing this variant
- **Per-case comments** — Specific to the current case context; offered only where one case is open and the annotation scope is that case

Comments and the evidence editor open for input once the stored values are loaded. If they cannot be loaded, VarLens says so and offers **Retry**; until then nothing can be saved over them.

A save that is not answered within a few seconds is reported as "may not be saved"; the message is replaced as soon as VarLens finds out that the change was stored after all. If another user changed the ACMG class of a variant, or the variant already had a class that was not loaded yet, your choice is not saved at first: VarLens shows the class that is stored now, and you choose again to replace it. A bulk action replaces the classes you see without asking; its ACMG menu says how many of the selected variants already have one. If one of them was changed since, nothing is saved and a message says so. **Undo** likewise restores nothing once a later change is stored. A comment that was changed while you were editing it is not overwritten either: both texts are shown, and you decide which one to keep. This also holds when two people save at the same moment: the first change is stored, and the other person is told.

## Tags

Create and assign custom tags (e.g., "Review", "Report", "Candidate") to organize variants. Tags can be managed in Settings and filtered in the toolbar.

## Working with Others (Web Version)

Stars, classes, comments and tags that another user sets appear within about a second in the tables, the details panel, the shortlist and open dialogs. So does another transcript that is selected for a variant, with its gene, impact and protein change. In the cohort view, tags and transcripts can take up to about 15 seconds.

The same goes for what is recorded about a case: status, sex, age, HPO terms, cohort groups, case comments, metrics, external IDs and data info, and for new and deleted cases in the case list. Phenotype scores follow the HPO terms and the sex of the case.

Gene panels, gene lists, region files, families, tags, filter presets and shortlist rankings are shared too, and their lists follow every change. If a panel, family or tag that you filter by is deleted, it leaves the filter and a message tells you that the results are no longer restricted to it. A preset that another user changes or deletes is no longer shown as active; your filters stay as they are. If the shortlist ranking you are using is deleted or hidden, another one is selected and a message names it.

A list does not change by itself while you work in it. If it is filtered by stars, comments, classes or tags, by a gene panel or by an inheritance mode, if it is sorted or filtered by phenotype score, gene, impact or another value of the transcript, or if a shortlist ranks by such values, by stars or by HPO terms, a change of just that by another user could add, remove or move rows. The rows stay where they are, only their annotations and scores are updated, and a notice below the table (or above the shortlist) says that the list may be out of date. **Refresh** loads it again.

What you are typing or have chosen but not saved is kept. If the evidence or the class of a variant is changed while you have unapplied ACMG criteria, the editor names what is stored now. **Apply classification** is then switched off, and you replace the stored class with **Replace with mine** or discard yours. A value that you change in the case metadata, an HPO term, a case comment, a metric, a cohort group, a gene panel, a gene list, a family or a shortlist ranking is not saved over a newer one either, even if that arrives at the moment you click: VarLens shows what is stored now, and you replace it or keep it. The same goes for a class that you give to several selected variants. What counts is what you could see when you opened a menu or the question before deleting: if somebody else saves while it is open, your choice is refused, and you can look at the new value and choose again. A change that appears only a moment before your click or before you open the menu, too short to read it, is not replaced or deleted either; choose again once you have seen it. What you saved yourself never holds you up. A button that replaces a stored value can be clicked only after a short moment, so that a click meant for something else does not trigger it. Nothing is deleted that somebody else has just changed. If somebody deletes the gene panel, gene list, family, tag, cohort group or shortlist ranking that you are editing, the form says so and can no longer save it; what you entered stays there to be copied. Stars, and tags, groups or HPO terms that two people add at the same time, are all kept. If the open case is deleted, VarLens closes it and shows the text and criteria you had not saved, so that you can copy them.

While one of these forms is being saved, it takes no input and its dialog stays open. If the server does not answer, the form becomes usable again after some seconds, keeps what you typed and says that the change may not be saved; check what is stored before you save again. If you save a new gene panel, gene list, family or case comment again, VarLens looks first whether it was stored after all and completes that one instead of creating a second. Closing a dialog with **Escape** or its close button asks before it discards something you entered.

If you sign out in one browser tab, every other tab of that browser goes to the sign-in page too. The same happens when your session expires or an administrator deactivates your account or changes your role or password. If you had typed something that may not have been saved, that tab shows you the text first, so that you can copy it. As soon as another user signs in to that browser, the text is no longer shown and every tab changes to the new user. A tab that did not notice cannot read or save anything as the new user.

If the connection to the server is lost, for example after the computer slept or while the server restarts, the footer says **Live updates interrupted**. What others change does not appear until VarLens has connected again, which it keeps trying by itself; then everything on screen is read again. A user can have live updates in up to 24 browser tabs at a time, on all computers together; the footer of a further tab shows the same message.
