/**
 * What an audited call acted on, as numeric ids for its audit row.
 *
 * Ids only: names, comments, terms and external ids are patient data and stay
 * out of the trail. `sanitizeAuditField` (src/shared/audit/audit-contract.ts)
 * lets exactly these keys through. A created object is identified by the id
 * in the call's result, everything else by the call's arguments.
 *
 * Every write that `secure()` audits has an entry, or a written reason for
 * having none; `tests/web-gate/operation-security-registry.test.ts` checks it.
 */

export interface AuditTarget {
  case_id?: number
  /** The case that an overwriting import replaced. */
  replaced_case_id?: number
  /** Row id within the case; not stable across a re-import. */
  variant_id?: number
  /** Id of the edited object itself: comment, tag, cohort group, panel, ... */
  object_id?: number
}

/** One audit row is written per returned target, none for an empty list. */
type TargetOf = (args: readonly unknown[], result: unknown) => AuditTarget | AuditTarget[]

const num = (value: unknown): number | undefined => (typeof value === 'number' ? value : undefined)
const field = (value: unknown, key: string): number | undefined =>
  value !== null && typeof value === 'object'
    ? num((value as Record<string, unknown>)[key])
    : undefined

const caseArg: TargetOf = ([caseId]) => ({ case_id: num(caseId) })
const objectArg: TargetOf = ([id]) => ({ object_id: num(id) })
const caseAndObject: TargetOf = ([caseId, id]) => ({ case_id: num(caseId), object_id: num(id) })
const objectAndCase: TargetOf = ([id, caseId]) => ({ case_id: num(caseId), object_id: num(id) })
const caseVariant: TargetOf = ([caseId, variantId]) => ({
  case_id: num(caseId),
  variant_id: num(variantId)
})
const caseVariantObject: TargetOf = ([caseId, variantId, id]) => ({
  case_id: num(caseId),
  variant_id: num(variantId),
  object_id: num(id)
})
const variantArg: TargetOf = ([variantId]) => ({ variant_id: num(variantId) })
const created: TargetOf = (_args, result) => ({ object_id: field(result, 'id') })
/**
 * Cancelled, or every file failed: the import resolves with case 0 and stored
 * nothing. No row then, as for an import that is refused or throws.
 */
const importedCase: TargetOf = (_args, result) => {
  const caseId = field(result, 'caseId')
  return caseId === 0 ? [] : { case_id: caseId }
}

const OWN_ROW = 'The write adds its own audit row that names the variant.'
const NO_OBJECT = 'Affects no stored object.'
const CACHE = 'Empties a whole cache of public reference data.'

export const AUDIT_TARGETS: Readonly<Record<string, TargetOf | string>> = Object.freeze({
  'cases:resolveBuildReviews': ([choices]) =>
    Array.isArray(choices) && choices.length > 0
      ? choices.map((choice) => ({ case_id: field(choice, 'caseId') }))
      : {},

  'case-metadata:upsert': caseArg,
  'case-metadata:createCohort': created,
  'case-metadata:updateCohort': objectArg,
  'case-metadata:deleteCohort': objectArg,
  'case-metadata:assignCohort': caseAndObject,
  'case-metadata:removeCohort': caseAndObject,
  'case-metadata:setCohorts': caseArg,
  'case-metadata:assignHpoTerm': caseArg,
  'case-metadata:removeHpoTerm': caseArg,
  'case-metadata:upsertDataInfo': caseArg,
  'case-metadata:upsertExternalId': caseArg,
  'case-metadata:deleteExternalId': caseArg,

  'case-comments:create': ([caseId], result) => ({
    case_id: num(caseId),
    object_id: field(result, 'id')
  }),
  'case-comments:update': ([id], result) => ({
    case_id: field(result, 'case_id'),
    object_id: num(id)
  }),
  'case-comments:delete': ([id], result) => ({
    case_id: field(result, 'case_id'),
    object_id: num(id)
  }),
  'case-metrics:createDefinition': created,
  'case-metrics:upsert': caseAndObject,
  'case-metrics:delete': caseAndObject,

  'annotations:upsertGlobal': OWN_ROW,
  'annotations:deleteGlobal': OWN_ROW,
  'annotations:upsertPerCase': caseVariant,
  'annotations:deletePerCase': caseVariant,
  'annotations:batchUpsertPerCase': caseArg,
  'tags:create': created,
  'tags:update': objectArg,
  'tags:delete': objectArg,
  'tags:assignVariantTag': caseVariantObject,
  'tags:removeVariantTag': caseVariantObject,
  'tags:setVariantTags': caseVariant,

  'import:start': importedCase,
  'import:startMultiFile': importedCase,
  'import:cancel': NO_OBJECT,
  // Accepting the batch stores nothing: it adds one row per imported case itself.
  'batch-import:start': () => [],
  'batch-import:cancel': NO_OBJECT,
  'batch-import:extractZip': NO_OBJECT,
  'batch-import:cleanupZipTemp': NO_OBJECT,
  'cohort:runAssociation': NO_OBJECT,
  'cohort:cancelAssociation': NO_OBJECT,
  'jobs:cancel': NO_OBJECT,

  'panels:create': created,
  'panels:importPanelApp': created,
  'panels:generateStringDb': created,
  'panels:duplicate': created,
  'panels:update': ([params]) => ({ object_id: field(params, 'id') }),
  'panels:delete': objectArg,
  'panels:setGenes': objectArg,
  'panels:activate': caseAndObject,
  'panels:deactivate': caseAndObject,
  'gene-lists:create': created,
  'gene-lists:delete': objectArg,
  'gene-lists:setGenes': objectArg,
  'region-files:create': created,
  'region-files:delete': objectArg,
  'region-files:importBed': objectArg,

  'presets:create': created,
  'presets:update': objectArg,
  'presets:delete': objectArg,
  'presets:reorder': 'Changes only the order in which all presets are listed.',
  'analysis-groups:create': created,
  'analysis-groups:update': objectArg,
  'analysis-groups:delete': objectArg,
  'analysis-groups:addMember': ([member]) => ({
    case_id: field(member, 'caseId'),
    object_id: field(member, 'groupId')
  }),
  'analysis-groups:removeMember': objectAndCase,
  'transcripts:switch': variantArg,
  'transcripts:insertAndSwitch': variantArg,

  'vep:clearCache': CACHE,
  'hpo:clearCache': CACHE,
  'myvariant:clearCache': CACHE,
  'spliceai:clearCache': CACHE,

  // Reads that take data out of the application.
  'export:variants': caseArg
} satisfies Record<string, TargetOf | string>)

/** A map, so that no name reaches a method every object inherits (`constructor`). */
const TARGETS = new Map(Object.entries(AUDIT_TARGETS))

/** The targets of one successful call: a single empty one when none is known, [] for no row. */
export function auditTargets(
  key: string,
  args: readonly unknown[],
  result: unknown
): AuditTarget[] {
  const target = TARGETS.get(key)
  if (typeof target !== 'function') return [{}]
  return [target(args, result)].flat()
}
