import { Transform, TransformCallback } from 'node:stream'
import type { Variant } from '../../database/types'
import type { TranscriptInsertRow } from '../../../shared/types/transcript'
import { canonicalizeTranscriptSemantics } from '../../../shared/types/transcript'
import { setRecordBytes } from '../bounded-batcher'
import { noteLostNumber, noteReferenceMismatch } from '../import-outcome'
import { parseFiniteFloat, readSourceNumber, type SourceNumber } from '../numeric-value'
import { OBJECT_FORMAT_COLUMNS } from '../../../shared/config/import-fields.config'
import { FieldProfileResolver, jsonValueText } from '../../../shared/utils/import-field-profile'
import { hpoMatchText } from './hpo-match'
import { CONTIG_NAME_TOO_LONG, MAX_CONTIG_NAME_CHARS } from '../../../shared/utils/contig'
import { sequenceEnd } from '../../../shared/genome/sequence-end'
import { leftAlignAlleles } from '../../../shared/utils/trim-alleles'
import type { ContigReferenceLookup } from '../vcf/FastaIndexedReader'

type MappedVariant = Omit<Variant, 'id' | 'case_id'>

type MappedVariantWithTranscripts = MappedVariant & {
  _transcripts?: TranscriptInsertRow[]
}

/**
 * Mode of inheritance object from object-based export format
 */
interface MoiItem {
  accessionId: number
  name: string
  abbreviation: string | null
}

/**
 * Raw variant object from object-based export format
 */
export interface ObjectFormatVariant {
  lims_id?: string
  person_id?: number
  analysis_id?: number
  chr: string
  pos: number
  ref: string
  alt: string
  gene_symbol?: string | null
  omim_mim_number?: string | null
  consequence?: string | null
  gnomad_af?: number | null
  cadd?: number | null
  clinvar?: string | null
  gt_num?: string | null
  func?: string | null
  qual?: number | null
  hpo_sim_score?: number | null
  transcript?: string | null
  cdna?: string | null
  aa_change?: string | null
  moi?: MoiItem[] | null
  /** Patient HPO terms that matched the gene (varvis): term objects like `moi`, or text. */
  hpo_match?: MoiItem[] | MoiItem | string[] | string | null
}

/**
 * Normalize a value that should be a string or null.
 * Handles edge cases like empty arrays, "[]" strings, etc.
 */
function normalizeString(value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (Array.isArray(value)) return value.length > 0 ? String(value[0]) : null
  if (typeof value === 'string') {
    // Handle stringified empty arrays like "[]"
    if (value === '[]' || value === '') return null
    return value
  }
  return String(value)
}

/**
 * ObjectFormatMapper - Transform stream that maps object-based variants to database format.
 *
 * This handles the "new" export format where variants are full objects with named properties,
 * as opposed to the columnar format with positional tuples.
 */
export class ObjectFormatMapper extends Transform {
  /**
   * @param takeRecordBytes source size of the next input record, if tracked
   * @param onSkip told about every record dropped for a missing required field
   * @param fields decides where properties without a column go (default: keep all)
   * @param referenceLookup optional per-contig reference window lookup for repeat left-alignment
   */
  constructor(
    private readonly takeRecordBytes?: () => number,
    private readonly onSkip?: (reason: string) => void,
    private readonly fields: FieldProfileResolver = new FieldProfileResolver(),
    private readonly referenceLookup: ContigReferenceLookup | null = null
  ) {
    super({ objectMode: true })
  }

  /** Properties without a column, and unread numbers, as `info_json`, per the field profile. */
  private infoJson(
    variant: ObjectFormatVariant,
    numbers: Readonly<Record<string, SourceNumber>>
  ): string | null {
    const record = this.fields.record()
    for (const [name, value] of Object.entries(variant)) {
      // A column's own text is only kept when the column does not show it.
      const isColumn = Object.prototype.hasOwnProperty.call(OBJECT_FORMAT_COLUMNS, name)
      if (isColumn && numbers[name]?.lost === undefined) continue
      const text = jsonValueText(value)
      if (text !== null) record.set('JSON', name, text)
    }
    return record.toJson()
  }

  _transform(
    chunk: { key: number; value: ObjectFormatVariant },
    _encoding: BufferEncoding,
    callback: TransformCallback
  ): void {
    try {
      const recordBytes = this.takeRecordBytes?.()
      // A `null` in the list is an entry without fields: skipped below like one.
      const variant = chunk.value ?? ({} as ObjectFormatVariant)

      // Convert moi array to string format (using abbreviations)
      let moiString: string | null = null
      if (variant.moi !== null && variant.moi !== undefined) {
        const isArray: boolean = Array.isArray(variant.moi)
        if (isArray && variant.moi.length > 0) {
          // Extract abbreviations, filter out nulls, join with comma
          const abbrevs = variant.moi
            .map((item) => item?.abbreviation)
            .filter((abbr): abbr is string => abbr !== null && abbr !== undefined)
          if (abbrevs.length > 0) {
            moiString = abbrevs.join(', ')
          }
        }
      }

      const semantics = canonicalizeTranscriptSemantics(
        normalizeString(variant.consequence),
        normalizeString(variant.func)
      )
      const numbers = {
        gnomad_af: readSourceNumber(variant.gnomad_af, 'frequency'),
        cadd: readSourceNumber(variant.cadd, 'score'),
        qual: readSourceNumber(variant.qual, 'score'),
        hpo_sim_score: readSourceNumber(variant.hpo_sim_score, 'score')
      }
      const mapped: MappedVariant = {
        chr: normalizeString(variant.chr) ?? '',
        // A missing position stays null and is rejected below, not stored as 0.
        pos: parseFiniteFloat(variant.pos) as number,
        ref: normalizeString(variant.ref) ?? '',
        alt: normalizeString(variant.alt) ?? '',
        gene_symbol: normalizeString(variant.gene_symbol),
        omim_mim_number: normalizeString(variant.omim_mim_number),
        consequence: semantics.consequence,
        gnomad_af: numbers.gnomad_af.value,
        cadd: numbers.cadd.value,
        clinvar: normalizeString(variant.clinvar),
        gt_num: normalizeString(variant.gt_num),
        func: semantics.func,
        qual: numbers.qual.value,
        hpo_sim_score: numbers.hpo_sim_score.value,
        transcript: normalizeString(variant.transcript),
        cdna: normalizeString(variant.cdna),
        aa_change: normalizeString(variant.aa_change),
        moi: moiString,
        hpo_match: hpoMatchText(variant.hpo_match),
        gq: null,
        dp: null,
        ad_ref: null,
        ad_alt: null,
        ab: null,
        filter: null,
        info_json: this.infoJson(variant, numbers),
        source_format: null
      }

      // Build single transcript row if transcript is present
      if (mapped.transcript !== null) {
        ;(mapped as MappedVariantWithTranscripts)._transcripts = [
          {
            transcript_id: mapped.transcript,
            gene_symbol: mapped.gene_symbol,
            consequence: mapped.consequence,
            func: mapped.func,
            cdna: mapped.cdna,
            aa_change: mapped.aa_change,
            hpo_sim_score: mapped.hpo_sim_score,
            moi: mapped.moi,
            is_selected: 1
          }
        ]
      }

      // Validate required fields
      if (
        mapped.chr === undefined ||
        mapped.chr === null ||
        mapped.chr === '' ||
        typeof mapped.pos !== 'number' ||
        !Number.isSafeInteger(mapped.pos) ||
        mapped.pos <= 0 ||
        mapped.ref === undefined ||
        mapped.ref === null ||
        mapped.ref === '' ||
        mapped.alt === undefined ||
        mapped.alt === null ||
        mapped.alt === ''
      ) {
        this.onSkip?.('JSON variant without chr, pos, ref or alt')
        callback(null)
        return
      }
      if (mapped.chr.length > MAX_CONTIG_NAME_CHARS) {
        this.onSkip?.(CONTIG_NAME_TOO_LONG)
        callback(null)
        return
      }

      for (const { lost } of Object.values(numbers)) noteLostNumber(lost)

      // Minimal alleles (#587), so a padded spelling matches the VCF import's.
      Object.assign(
        mapped,
        leftAlignAlleles(
          mapped.pos,
          mapped.ref,
          mapped.alt,
          this.referenceLookup?.(mapped.chr),
          noteReferenceMismatch
        )
      )
      mapped.variant_type ??= mapped.ref.length === 1 && mapped.alt.length === 1 ? 'snv' : 'indel'
      mapped.end_pos ??= sequenceEnd(mapped.pos, mapped.ref, mapped.alt)
      if (recordBytes !== undefined) setRecordBytes(mapped, recordBytes)
      this.push(mapped as MappedVariantWithTranscripts)
      callback()
    } catch (error) {
      callback(error instanceof Error ? error : new Error(String(error)))
    }
  }
}

export function createObjectFormatMapper(
  takeRecordBytes?: () => number,
  onSkip?: (reason: string) => void,
  fields?: FieldProfileResolver,
  referenceLookup?: ContigReferenceLookup | null
): ObjectFormatMapper {
  return new ObjectFormatMapper(takeRecordBytes, onSkip, fields, referenceLookup ?? null)
}
