/**
 * The optional last argument of a write that shared users can make at the same
 * time (`src/shared/types/expected-values.ts`): per field, the values the
 * caller has seen. One table for the desktop handlers, the web dispatcher and
 * the OpenAPI documents.
 */
import { z } from 'zod'

import { MAX_SEEN_VALUES } from '../../types/expected-values'
import { APP_CONFIG } from '../../config/app.config'

export const EXPECTED_VALUES_DESCRIPTION =
  'Optional: per field, the values you have read. The save is refused with status 409 and code ' +
  'STORED_VALUE_CHANGED, and nothing is written, when a field holds neither one of them nor ' +
  'the new value; `details.stored` has what is stored now (null: deleted), `details.changed` ' +
  'the fields. [null] stands for a field in which nothing is stored. Leave a field out to replace ' +
  'whatever is stored in it.'

const scalar = z.union([z.string(), z.number(), z.boolean(), z.null()])
const gene = z.object({ hgncId: z.string(), symbol: z.string() })
const member = z.object({
  caseId: z.number().int(),
  role: z.string(),
  affectedStatus: z.string(),
  individualId: z.string().nullish()
})

/** Not null: that would read like "nothing stored", which is `[null]`, but compare nothing. */
const seen = (value: z.ZodType): z.ZodType => z.array(value).min(1).max(MAX_SEEN_VALUES).optional()
const list = (entry: z.ZodType): z.ZodType => seen(z.array(entry))

function fields(names: readonly string[], more: Record<string, z.ZodType> = {}): z.ZodType {
  const scalars = Object.fromEntries(names.map((name) => [name, seen(scalar)]))
  return z.strictObject({ ...scalars, ...more }).describe(EXPECTED_VALUES_DESCRIPTION)
}

const DATA_INFO = [
  'platform',
  'platform_details',
  'af_filter',
  'gene_list_filter',
  'region_filter',
  'quality_filter',
  'data_notes',
  'gene_list_id',
  'region_file_id'
]
const PER_CASE = ['per_case_comment', 'starred', 'acmg_classification', 'acmg_evidence']
const GLOBAL = ['global_comment', 'starred', 'acmg_classification', 'acmg_evidence']
const NAMED = ['name', 'description']
const TAG = ['name', 'color']
const METRIC = ['numeric_value', 'text_value', 'date_value']

const cohortGroup = fields(NAMED)
const hpoTerm = z
  .strictObject({ status: seen(z.enum(['present', 'key', 'excluded']).nullable()) })
  .describe(EXPECTED_VALUES_DESCRIPTION)
const externalId = fields(['id_value'])
const comment = fields(['content'])
const metric = fields(METRIC)
const tag = fields(TAG)
const panel = fields([...NAMED, 'version', 'updated_at'], { genes: list(gene) })
const geneList = fields([...NAMED, 'updated_at'], { genes: list(z.string()) })
const family = fields([...NAMED, 'updated_at'], { members: list(member) })
const preset = fields([...NAMED, 'kind', 'isVisible', 'sortOrder', 'updatedAt'], {
  filterJson: seen(z.record(z.string(), z.unknown()))
})
const transcript = fields(['transcript'])

/** By write task: the position of the argument, and its form. */
export const EXPECTED_VALUES_ARGS = {
  'annotations:upsertGlobal': { at: 6, schema: fields(GLOBAL) },
  'annotations:upsertPerCase': { at: 3, schema: fields(PER_CASE) },
  'annotations:batchUpsertPerCase': {
    at: 3,
    schema: z
      .record(z.string().regex(/^\d+$/), fields(PER_CASE))
      .refine((rows) => Object.keys(rows).length <= APP_CONFIG.BULK_TRIAGE_MAX)
      .describe(`By variant id. ${EXPECTED_VALUES_DESCRIPTION}`)
  },
  'case-metadata:upsert': {
    at: 2,
    schema: fields(['affected_status', 'sex', 'notes', 'age', 'date_of_birth'])
  },
  'case-metadata:updateCohort': { at: 2, schema: cohortGroup },
  'case-metadata:deleteCohort': { at: 1, schema: cohortGroup },
  'case-metadata:setCohorts': { at: 2, schema: fields([], { cohortIds: list(z.number()) }) },
  'case-metadata:assignHpoTerm': { at: 4, schema: hpoTerm },
  'case-metadata:removeHpoTerm': { at: 2, schema: hpoTerm },
  'case-metadata:upsertDataInfo': { at: 2, schema: fields(DATA_INFO) },
  'case-metadata:upsertExternalId': { at: 3, schema: externalId },
  'case-metadata:deleteExternalId': { at: 2, schema: externalId },
  'case-comments:update': { at: 2, schema: comment },
  'case-comments:delete': { at: 1, schema: comment },
  'case-metrics:upsert': { at: 3, schema: metric },
  'case-metrics:delete': { at: 2, schema: metric },
  'tags:update': { at: 2, schema: tag },
  'tags:delete': { at: 1, schema: tag },
  'tags:setVariantTags': { at: 3, schema: fields([], { tagIds: list(z.number()) }) },
  'panels:update': { at: 1, schema: panel },
  'panels:delete': { at: 1, schema: panel },
  'panels:setGenes': { at: 2, schema: panel },
  'gene-lists:delete': { at: 1, schema: geneList },
  'gene-lists:setGenes': { at: 2, schema: geneList },
  'presets:update': { at: 2, schema: preset },
  'presets:delete': { at: 1, schema: preset },
  'analysis-groups:update': { at: 2, schema: family },
  'analysis-groups:delete': { at: 1, schema: family },
  'transcripts:switch': { at: 2, schema: transcript },
  'transcripts:insertAndSwitch': { at: 2, schema: transcript }
} as const satisfies Record<string, { at: number; schema: z.ZodType }>

export type GuardedWrite = keyof typeof EXPECTED_VALUES_ARGS
