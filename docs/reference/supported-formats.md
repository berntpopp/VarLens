# Supported Formats

VarLens supports several JSON-based data formats for variant import.

## JSON Columnar Format

The most common format. Data is organized with a header array describing columns and a data array of row values.

```json
{
  "CaseName": {
    "header": [
      { "id": "Chr", "type": "text", "label": "Chromosome" },
      { "id": "Pos", "type": "number", "label": "Position" },
      { "id": "Ref", "type": "text", "label": "Reference" },
      { "id": "Alt", "type": "text", "label": "Alternate" },
      { "id": "Gene", "type": "dictionary", "label": "Gene",
        "dataDictionary": { "1": "BRCA1", "2": "TP53" } },
      { "id": "Consequence", "type": "dictionary", "label": "Consequence",
        "dataDictionary": { "1": "HIGH", "2": "MODERATE" } }
    ],
    "data": [
      ["1", 100000, "A", "G", "1", "2"],
      ["17", 200000, "C", "T", "2", "1"]
    ]
  }
}
```

### Header Types

- **text** — Plain text value
- **number** — Numeric value
- **dictionary** — Lookup value referencing a dictionary map in the header

### Recognized Column IDs

| Column ID | Maps to | Notes |
|-----------|---------|-------|
| `Chr` | Chromosome | |
| `Pos` | Position | |
| `Ref` | Reference allele | |
| `Alt` | Alternate allele | |
| `Gene` | Gene symbol | Dictionary type |
| `Consequence` / `Impact` | Consequence severity | Dictionary: 1=HIGH, 2=MODERATE, 3=LOW, 4=MODIFIER |
| `Func` / `VarType` | Functional class | |
| `selectedTranscript` | Transcript | Dictionary type |
| `cDNA` / `HGVS_C` | cDNA change | |
| `AAChange` / `HGVS_P` | Protein change | |
| `GnomadAF` / `GnomTotal` | gnomAD AF | |
| `CADDPhredScore` | CADD score | |
| `Qual-Index` / `Qual` | Quality score | |
| `ClinVSig` / `ClinVar` | ClinVar significance | |
| `GTNum-Index` / `Genotype` | Genotype | |
| `HpoSimScore` | HPO similarity | Dictionary type |
| `MoI` | Mode of inheritance | Dictionary: AD, AR, XLD, etc. |
| `Omim` | OMIM number | |

## JSON Object Format

Structured format with metadata and sample-level variant objects:

```json
{
  "metadata": { "version": "1.0" },
  "samples": {
    "SampleA": {
      "variants": [
        {
          "chr": "1",
          "pos": 100000,
          "ref": "A",
          "alt": "G",
          "gene_symbol": "GENE1"
        }
      ]
    }
  }
}
```

A file can hold several samples, and so can a columnar file with several case names at its top level. The import wizard lists them and creates one case for each sample you select, as it does for a multi-sample VCF. Each sample needs a name of its own in the file: two samples of the same name cannot be told apart and are not imported.

## JSON Simple Format

A flat array of variant objects:

```json
{
  "variants": [
    {
      "chr": "1",
      "pos": 100000,
      "ref": "A",
      "alt": "G"
    }
  ]
}
```

## How VCF Values Are Read

- **gnomAD frequency and CADD at multi-allelic sites.** `Number=A` and `Number=R` fields are read per alternate allele, and a single `Number=1` value applies to the whole record. A list with one value per alternate allele is always read per allele; `<NON_REF>`, `<*>` and `*` need no value of their own. A single value of a field declared `Number=.`, or not declared at all, does not say which allele it belongs to: the column stays empty and the text is kept in the variant's additional fields.
- **Several values joined by `&`.** VEP joins the values of several matching records, which for custom annotations include records of other alleles at the position. A frequency is taken only if all joined values are the same; otherwise the column stays empty, so neither a rare variant is hidden nor a common one shown as rare. An empty frequency then does **not** mean that the variant is absent from gnomAD: it still passes a frequency filter, and the additional fields keep the original text. CADD takes the highest value. JSON imports follow the same rules.
- **Exome and genome frequency.** The first of `gnomADe_AF`, `gnomADg_AF` and `gnomAD_AF` with a readable value decides. If its joined values differ, the column stays empty even when another one is clear.
- **Text that is not a number** (`0,01`, `<0.0001`) leaves the column empty and is kept in the additional fields. The import summary counts these values and the unclear ones.
- **Decimal `GQ` and `DP`** (freeBayes and others) are rounded down. A call without `GQ` or `DP` passes the corresponding import filter.
- **Transcript.** With VEP annotation the row shows the MANE Select transcript, then the canonical one, then the one with the highest impact. A gene the variant only lies next to (upstream or downstream) gives way to a protein-coding gene whose protein it changes (`HIGH` or `MODERATE` impact). All transcripts are listed in the variant details.
- **CNV callers.** `<DEL>` and `<DUP>` calls of Spectre, CNVkit, ExomeDepth and GATK gCNV are imported as CNVs with their copy number, those of other callers as structural variants. `<CNV>` and `SVTYPE=CNV` are always CNVs. The caller is taken from the tool name in the `##source` or `##command` header line.
- **Reference FASTA (optional).** With the environment variable `VARLENS_REFERENCE_FASTA` set to a FASTA file that has a `.fai` index, indels are left-aligned on import. It must be the genome build of the imported files: an indel whose REF allele differs from the FASTA is left where it is, and the summary counts such indels.

## Compression

All formats can be gzip-compressed (`.json.gz`, `.vcf.gz`) or plain (`.json`, `.vcf`).
