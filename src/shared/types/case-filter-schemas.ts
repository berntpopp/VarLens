/**
 * Request fields of the filters on what one case has: its tags, annotations and
 * inheritance. The case and the cohort request take the same ones
 * (ipc-schemas.ts), so a filter of one view is never dropped by the other.
 */
import { z } from 'zod'
import { SOLO_MODES, TRIO_MODES } from './inheritance'

/** Accepts null for "not set", as the renderer sends it. */
const optional = <T extends z.ZodType>(schema: T) =>
  schema.nullish().transform((val) => val ?? undefined)

export const nullishStringArray = () => optional(z.array(z.string()))
export const nullishUnitNumber = () => optional(z.number().min(0).max(1))
export const nullishPositiveInt = () => optional(z.number().int().positive())
const nullishNonNegInt = () => optional(z.number().int().nonnegative())

export const CASE_FILTER_FIELDS = {
  tag_ids: optional(z.array(z.number().int().positive())),
  starred_only: z.boolean().optional(),
  has_comment: z.boolean().optional(),
  acmg_classifications: nullishStringArray(),
  annotation_scope: z.enum(['case', 'all']).optional(),
  inheritance_modes: optional(
    z.array(z.enum([...SOLO_MODES, ...TRIO_MODES] as [string, ...string[]]))
  ),
  analysis_group_id: nullishPositiveInt(),
  consider_phasing: optional(z.boolean()),
  de_novo_min_gq: nullishNonNegInt(),
  de_novo_min_dp: nullishNonNegInt(),
  de_novo_min_ab: nullishUnitNumber(),
  de_novo_max_parent_ab: nullishUnitNumber()
}
