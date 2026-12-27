/**
 * VCF Mapper
 *
 * Orchestrates all VCF parsers to transform VcfRawRecords into VarLens
 * Variant objects ready for the BatchAccumulator.
 */

import type {
  AnnotationResult,
  VcfRawRecord,
  VcfHeader,
  VcfMappedVariant,
  InfoFieldMapping
} from './types'
import {
  effectiveAdNumber,
  isVariantAllele,
  splitAlleleForSample,
  unevenInfoFields
} from './vcf-allele-splitter'
import { parseAnnotationsForAlleles } from './vcf-annotation-parser'
import { isVepClinSigAlleleSpecific, normalizeVepClinSig } from './vep-clin-sig'
import { parseGenotype, sumAdVector } from './vcf-genotype-parser'
import { applyInfoFieldRegistry } from './info-field-registry'
import { noteReferenceMismatch } from '../import-outcome'
import { readSourceNumber, type NumberKind } from '../numeric-value'
import { detectVariantType } from './variant-type-detector'
import { extractSvFields, extractCnvFields, extractStrFields } from './extension-parsers'
import {
  splitGenotypeAlleles,
  VcfResourceLimitError,
  withoutLeadingPhase
} from './vcf-resource-limits'
import {
  ANN_COLUMN_FIELDS,
  ANN_FIELD_NAMES,
  CSQ_COLUMN_FIELDS
} from '../../../shared/config/import-fields.config'
import { FieldProfileResolver } from '../../../shared/utils/import-field-profile'
import { sequenceEnd } from '../../../shared/genome/sequence-end'
import {
  isTrimmableVariantType,
  leftAlignAlleles,
  trimmedVariantType
} from '../../../shared/utils/trim-alleles'
import type { ContigReferenceLookup } from './FastaIndexedReader'

export type { ContigReferenceLookup }

/** CSQ subfields whose column holds one number (vcf-csq-extractor.ts). */
const CSQ_NUMBER_FIELDS = new Map<string, NumberKind>([
  ['gnomADe_AF', 'frequency'],
  ['CADD_PHRED', 'score']
])
const MAX_VCF_EXPANDED_RECORD_BYTES = 64 * 1024 * 1024
const MAX_VCF_ALLELE_EXPANSION_WORK = 1_000_000

/** Parse integer from string, returning null for missing/invalid values */
function parseIntOrNull(val: string | undefined): number | null {
  if (val === undefined || val === '' || val === '.') return null
  const n = parseInt(val, 10)
  return Number.isNaN(n) ? null : n
}

/**
 * Map a VcfRawRecord into zero or more VcfMappedVariant objects.
 *
 * Returns zero variants if the selected sample has no ALT allele (0/0 or ./.).
 * Returns one variant for single-allelic sites with a non-ref genotype.
 * Returns multiple variants for multi-allelic sites (one per ALT allele with a non-ref genotype).
 *
 * @param record - Raw VCF record
 * @param header - Parsed VCF header
 * @param sampleName - Which sample to extract genotype for
 * @param registry - INFO field mappings
 * @param callerName - Detected caller name (null if unknown)
 * @param fields - The file's field profile, seeded with {@link seedVcfFields}
 * @param referenceLookup - Optional per-contig reference window lookup for repeat left-alignment
 * @returns Array of mapped variants (may be empty)
 */
export function mapVcfRecord(
  record: VcfRawRecord,
  header: VcfHeader,
  sampleName: string,
  registry: InfoFieldMapping[],
  callerName: string | null = null,
  fields: FieldProfileResolver = seedVcfFields(new FieldProfileResolver(), header, registry),
  referenceLookup: ContigReferenceLookup | null = null
): VcfMappedVariant[] {
  const results: VcfMappedVariant[] = []
  const selectedValues = record.samples.get(sampleName)
  if (selectedValues === undefined) return results

  const gtIdx = record.format.indexOf('GT')
  const rawGt =
    gtIdx >= 0 && gtIdx < selectedValues.length ? withoutLeadingPhase(selectedValues[gtIdx]) : '.'
  const carriedAlleles = carriedAltAlleles(rawGt)
  // Thrown, so the import paths count the row as skipped; an empty result means hom-ref.
  for (const allele of carriedAlleles) {
    if (allele > record.alt.length) {
      throw new Error(
        `GT "${rawGt}" names allele ${allele} but the row has ${record.alt.length} ALT allele(s)`
      )
    }
  }
  const isNoCallGt = rawGt === '.' || rawGt === './.' || rawGt === '.|.'
  const targetAltIndexes: number[] = []

  for (let altIdx = 0; altIdx < record.alt.length; altIdx++) {
    const rawAlt = record.alt[altIdx]
    if (!isVariantAllele(rawAlt) && rawAlt !== '.') continue

    const isStructural =
      rawAlt.startsWith('<') ||
      rawAlt.includes('[') ||
      rawAlt.includes(']') ||
      record.info.has('SVTYPE')

    if (!isNoCallGt) {
      if (carriedAlleles.has(altIdx + 1)) {
        targetAltIndexes.push(altIdx)
      }
    } else if (isStructural) {
      targetAltIndexes.push(altIdx)
    }
  }

  if (targetAltIndexes.length === 0) {
    // No genotype at all: whether the sample carries the allele is unknown, which
    // is not hom-ref. Thrown, so the row is counted as skipped (a sites-only call
    // set would otherwise import as an empty case without a word).
    if ((gtIdx < 0 || gtIdx >= selectedValues.length) && record.alt.some(isVariantAllele)) {
      throw new Error('Row has no GT genotype for the selected sample')
    }
    return results
  }

  assertBoundedExpandedRecord(record, targetAltIndexes.length)
  assertBoundedAlleleExpansionWork(record, header, targetAltIndexes.length)
  const annotationByTarget = parseAnnotationsForAlleles(
    record.info,
    header,
    targetAltIndexes.map((index) => record.alt[index]),
    record.ref,
    targetAltIndexes,
    record.alt
  )

  const uneven = unevenInfoFields(record, header.infoDefs)

  const rawAdIdx = record.format.indexOf('AD')
  const rawAdStr = rawAdIdx >= 0 ? selectedValues[rawAdIdx] : undefined
  const adNum = effectiveAdNumber(header.formatDefs.get('AD')?.number, rawAdStr, record.alt.length)
  const fullAdTotal =
    record.alt.length > 1 && (adNum === 'A' || adNum === 'R') ? sumAdVector(rawAdStr) : null

  for (let targetIndex = 0; targetIndex < targetAltIndexes.length; targetIndex++) {
    const altIdx = targetAltIndexes[targetIndex]
    // Build only the one selected sample/ALT view that will be mapped.
    const rec = splitAlleleForSample(record, header.infoDefs, header.formatDefs, altIdx, sampleName)
    const sampleValues = rec.samples.get(sampleName)
    if (sampleValues === undefined) continue

    // Parse full genotype data (with altAlleleIndex=1 since already split)
    const genotype = parseGenotype(sampleValues, rec.format, 1, adNum, fullAdTotal)

    // Step 3: Select the pre-grouped annotation result for this ALT.
    const altAllele = rec.alt[0]
    const annotation = annotationByTarget[targetIndex]

    // Step 4: Apply INFO field registry
    const infoResult = applyInfoFieldRegistry(
      rec.info,
      registry,
      annotation,
      altIdx,
      record.alt,
      header.infoDefs,
      uneven
    )

    // Step 5: Assemble the mapped variant. Trimmed only now: the split keeps the
    // full REF (`ATT>A,AT` → `ATT>AT`) and CSQ/ANN matching needs the untrimmed ALT.
    // SV/CNV/STR records keep theirs: their identity is the locus (POS..END).
    const recordType = detectVariantType(rec.ref, altAllele, rec.info, callerName)
    const { pos, ref, alt } = isTrimmableVariantType(recordType)
      ? leftAlignAlleles(
          rec.pos,
          rec.ref,
          altAllele,
          referenceLookup?.(rec.chrom),
          noteReferenceMismatch
        )
      : { pos: rec.pos, ref: rec.ref, alt: altAllele }
    const mapped: VcfMappedVariant = {
      chr: rec.chrom,
      pos,
      ref,
      alt,
      gene_symbol: annotation.geneSymbol,
      omim_mim_number: null,
      consequence: annotation.impact,
      gnomad_af:
        annotation.gnomadAf ?? (infoResult.mappedValues.get('gnomad_af') as number | null) ?? null,
      cadd: annotation.cadd ?? (infoResult.mappedValues.get('cadd') as number | null) ?? null,
      clinvar:
        annotation.clinvar ??
        (infoResult.mappedValues.get('clinvar') as string | null) ??
        vepClinSigFallback(annotation, header),
      gt_num: genotype.gt,
      func: annotation.consequence,
      qual: rec.qual,
      hpo_sim_score: null,
      transcript: annotation.transcript,
      cdna: annotation.cdna,
      aa_change: annotation.aaChange,
      hpo_match: null,
      moi: null,
      gq: genotype.gq,
      dp: genotype.dp,
      ad_ref: genotype.adRef,
      ad_alt: genotype.adAlt,
      ab: genotype.ab,
      ps: genotype.ps,
      filter: rec.filter,
      info_json: vcfInfoJson(fields, header, infoResult.infoJson, annotation),
      source_format: 'vcf',
      _transcripts: annotation.transcripts.length > 0 ? annotation.transcripts : undefined,
      variant_type: trimmedVariantType(recordType, ref, alt),
      end_pos: parseIntOrNull(rec.info.get('END')) ?? sequenceEnd(pos, ref, alt),
      sv_type: rec.info.get('SVTYPE') ?? null,
      sv_length: parseIntOrNull(rec.info.get('SVLEN')),
      caller: callerName
    }

    const lostNumbers = [
      mapped.gnomad_af ?? annotation.gnomadAfLost ?? infoResult.lost.get('gnomad_af'),
      mapped.cadd ?? annotation.caddLost ?? infoResult.lost.get('cadd')
    ].filter((lost) => typeof lost === 'string')
    if (lostNumbers.length > 0) mapped._lostNumbers = lostNumbers

    if (uneven !== undefined) mapped._unevenFields = [...uneven.keys()]

    // Step 6: Attach extension data for non-SNV/indel variant types (build FORMAT Map lazily)
    const vt = mapped.variant_type
    if (vt === 'sv' || vt === 'cnv' || vt === 'str') {
      const sampleRawValues = new Map<string, string>()
      if (rec.format.length > 0) {
        for (let i = 0; i < rec.format.length; i++) {
          if (i < sampleValues.length && sampleValues[i] !== undefined) {
            sampleRawValues.set(rec.format[i], sampleValues[i])
          }
        }
      }
      if (vt === 'sv') {
        mapped._sv = extractSvFields(rec.info, sampleRawValues)
      } else if (vt === 'cnv') {
        mapped._cnv = extractCnvFields(rec.info, sampleRawValues)
      } else {
        mapped._str = extractStrFields(rec.info, sampleRawValues)
      }
    }

    results.push(mapped)
  }

  return results
}

/** Whether an annotation subfield maps to a column (then the profile never sees it). */
function isAnnotationColumn(header: VcfHeader, name: string): boolean {
  const columns = header.annotationType === 'ann' ? ANN_COLUMN_FIELDS : CSQ_COLUMN_FIELDS
  return Object.prototype.hasOwnProperty.call(columns, name)
}

/**
 * Resolve a VCF's fields in header order — INFO before the CSQ/ANN subfields —
 * so an INFO key keeps its name and a colliding subfield is the one suffixed.
 */
export function seedVcfFields(
  fields: FieldProfileResolver,
  header: VcfHeader,
  registry: InfoFieldMapping[]
): FieldProfileResolver {
  const mapped = new Set(registry.flatMap((mapping) => mapping.infoIds))
  const kept = [...header.infoDefs.values()].filter(
    ({ id }) => id !== 'CSQ' && id !== 'ANN' && !mapped.has(id)
  )
  fields.seed(
    'INFO',
    kept.map(({ id }) => id)
  )
  for (const def of kept) fields.describe('INFO', def.id, def.type, def.number)
  const unmapped = (name: string): boolean => !isAnnotationColumn(header, name)
  if (header.annotationType === 'csq' && header.csqFields !== null) {
    fields.seed('CSQ', header.csqFields.filter(unmapped))
  } else if (header.annotationType === 'ann') {
    fields.seed('ANN', ANN_FIELD_NAMES.filter(unmapped))
  }
  return fields
}

/** Unmapped INFO plus the selected transcript's unmapped subfields, per the field profile. */
function vcfInfoJson(
  fields: FieldProfileResolver,
  header: VcfHeader,
  unmappedInfo: Record<string, string> | null,
  annotation: AnnotationResult
): string | null {
  const record = fields.record()
  for (const [key, value] of Object.entries(unmappedInfo ?? {})) record.set('INFO', key, value)
  const origin = header.annotationType === 'ann' ? 'ANN' : 'CSQ'
  for (const [name, value] of annotation.selectedFields ?? []) {
    const kind = origin === 'CSQ' ? CSQ_NUMBER_FIELDS.get(name) : undefined
    // The text of a number the column does not show as written is kept as well.
    const isLost = kind !== undefined && readSourceNumber(value, kind).lost !== undefined
    if (isLost || !isAnnotationColumn(header, name)) record.set(origin, name, value)
  }
  return record.toJson()
}

function assertBoundedExpandedRecord(record: VcfRawRecord, mappedAltCount: number): void {
  if (mappedAltCount <= 1) return
  let retainedInfoBytes = 0
  for (const [key, value] of record.info) {
    if (key === 'CSQ' || key === 'ANN') continue
    retainedInfoBytes += Buffer.byteLength(key, 'utf8') + Buffer.byteLength(value, 'utf8')
  }
  const expandedBytes = retainedInfoBytes * mappedAltCount
  if (!Number.isSafeInteger(expandedBytes) || expandedBytes > MAX_VCF_EXPANDED_RECORD_BYTES) {
    throw new VcfResourceLimitError(
      `VCF record expanded output exceeds ${MAX_VCF_EXPANDED_RECORD_BYTES} bytes`
    )
  }
}

function assertBoundedAlleleExpansionWork(
  record: VcfRawRecord,
  header: VcfHeader,
  mappedAltCount: number
): void {
  if (mappedAltCount <= 1) return
  let alleleValuedFields = 0
  for (const key of record.info.keys()) {
    const number = header.infoDefs.get(key)?.number
    if (number === 'A' || number === 'R') alleleValuedFields += 1
  }
  for (const key of record.format) {
    const number = header.formatDefs.get(key)?.number
    if (number === 'A' || number === 'R') alleleValuedFields += 1
  }
  const work =
    mappedAltCount *
    (record.info.size + record.format.length + alleleValuedFields * record.alt.length)
  if (!Number.isSafeInteger(work) || work > MAX_VCF_ALLELE_EXPANSION_WORK) {
    throw new VcfResourceLimitError(
      `VCF record allele expansion exceeds work budget ${MAX_VCF_ALLELE_EXPANSION_WORK}`
    )
  }
}

/**
 * Check if a GT field value indicates the sample does NOT carry the ALT allele.
 *
 * After multi-allelic splitting, the target ALT allele is always remapped to "1".
 * A sample should be skipped if:
 * - The GT is no-call (all alleles are ".")
 * - The GT is ref-homozygous (all alleles are "0")
 * - The GT does not contain "1" at all (sample doesn't carry this specific ALT)
 */
function carriedAltAlleles(gt: string): Set<number> {
  const result = new Set<number>()
  if (gt === '.' || gt === './.' || gt === '.|.') return result
  const alleles = splitGenotypeAlleles(gt)
  if (alleles === null) throw new VcfResourceLimitError('Genotype ploidy exceeds 64 alleles')
  for (const allele of alleles) {
    if (!/^\d+$/.test(allele)) continue
    const value = Number(allele)
    if (Number.isSafeInteger(value) && value > 0) result.add(value)
  }
  return result
}

/**
 * Last-resort `clinvar` source: VEP CSQ `CLIN_SIG`, only when the header
 * proves it is allele-specific. Never overrides ClinVar_CLNSIG / INFO CLNSIG.
 */
function vepClinSigFallback(annotation: AnnotationResult, header: VcfHeader): string | null {
  if (annotation.vepClinSig == null || !isVepClinSigAlleleSpecific(header)) return null
  return normalizeVepClinSig(annotation.vepClinSig)
}
