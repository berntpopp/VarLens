/**
 * Every kind of record that two people can change at the same time, for the
 * tests of parallel saves: two different changes that both start from the same
 * stored state. Each one goes through the `WindowAPI` the renderer calls.
 */
import type { WindowAPI } from '../../src/shared/types/api'
import type { ExpectedValues } from '../../src/shared/types/expected-values'
import type { IpcResult } from '../../src/shared/types/errors'
import { unwrapIpcResult } from '../../src/shared/types/errors'

export interface SaveContext {
  api: WindowAPI
  caseId: number
  variantId: number
  coords: { chr: string; pos: number; ref: string; alt: string }
  /** Unique within the test file. */
  unique: string
}

type Save = (expected: ExpectedValues | undefined) => Promise<IpcResult<unknown>>

/** `field` of the record after each of the two changes; null: the record is gone. */
export interface PreparedSaves {
  expected: ExpectedValues
  saves: [Save, Save]
  outcomes: [unknown, unknown]
  stored: () => Promise<unknown>
}

export interface SaveKind {
  name: string
  field: string
  /** The table that the change writes to first: a test holds it between compare and write. */
  table: string
  prepare: (context: SaveContext) => Promise<PreparedSaves>
}

const ok = async <T>(result: Promise<IpcResult<T>>): Promise<T> => unwrapIpcResult(await result)
const BUILD = 'GRCh38'

type Prepare = SaveKind['prepare']
const kind = (name: string, field: string, table: string, prepare: Prepare): SaveKind => ({
  name,
  field,
  table,
  prepare
})

/** Two values of one field that is saved with `write`, first into nothing or over `before`. */
function edits<T>(
  field: string,
  before: T | null,
  [first, second]: [T, T],
  write: (value: T, expected?: ExpectedValues) => Promise<IpcResult<unknown>>,
  stored: () => Promise<unknown>
): PreparedSaves {
  return {
    expected: { [field]: [before] },
    saves: [(expected) => write(first, expected), (expected) => write(second, expected)],
    outcomes: [first, second],
    stored
  }
}

/** One saves a change of the record that the other one deletes. */
function changedOrDeleted(
  expected: ExpectedValues,
  outcome: unknown,
  change: Save,
  remove: Save,
  stored: () => Promise<unknown>
): PreparedSaves {
  return { expected, saves: [change, remove], outcomes: [outcome, null], stored }
}

const perCase = (
  field: 'per_case_comment' | 'acmg_classification',
  values: [string, string],
  before: string | null
): Prepare => {
  return async ({ api, caseId, variantId }) => {
    const write = (value: string | null, expected?: ExpectedValues) =>
      api.annotations.upsertPerCase(caseId, variantId, { [field]: value } as never, expected)
    if (before !== null) await ok(write(before))
    return edits<string>(field, before, values, write, async () => {
      const row = await ok(api.annotations.getPerCase(caseId, variantId))
      return (row as unknown as Record<string, unknown> | null)?.[field]
    })
  }
}

const caseMetadata = (field: string, before: string | null, values: [string, string]): Prepare => {
  return async ({ api, caseId }) => {
    const write = (value: string, expected?: ExpectedValues) =>
      api.caseMetadata.upsert(caseId, { [field]: value } as never, expected)
    if (before !== null) await ok(write(before))
    return edits(field, before, values, write, async () => {
      const row = await ok(api.caseMetadata.get(caseId))
      return (row as unknown as Record<string, unknown> | null)?.[field]
    })
  }
}

const member = (caseId: number, role: string): Record<string, unknown> => ({
  caseId,
  role,
  affectedStatus: 'unknown'
})

const TRANSCRIPT = {
  gene_symbol: 'BRCA1',
  consequence: null,
  func: null,
  cdna: null,
  aa_change: null,
  hpo_sim_score: null,
  moi: null,
  is_selected: 0
}

export const SAVE_KINDS: SaveKind[] = [
  kind(
    'first comment on a variant',
    'per_case_comment',
    'case_variant_annotations',
    perCase('per_case_comment', ['Ann', 'Ben'], null)
  ),
  kind(
    'comment on a variant',
    'per_case_comment',
    'case_variant_annotations',
    perCase('per_case_comment', ['Ann', 'Ben'], 'Before')
  ),
  kind(
    'class of a variant',
    'acmg_classification',
    'case_variant_annotations',
    perCase('acmg_classification', ['Pathogenic', 'Benign'], 'Uncertain significance')
  ),
  kind(
    'class of a variant: bulk change',
    'acmg_classification',
    'case_variant_annotations',
    async ({ api, caseId, variantId }) => {
      const pick = (acmg_classification: string, expected?: ExpectedValues) =>
        api.annotations.batchUpsertPerCase(
          caseId,
          [variantId],
          { acmg_classification } as never,
          expected && { [variantId]: expected }
        )
      await ok(pick('Uncertain significance'))
      return edits(
        'acmg_classification',
        'Uncertain significance',
        ['Pathogenic', 'Benign'],
        pick,
        async () => (await ok(api.annotations.getPerCase(caseId, variantId)))?.acmg_classification
      )
    }
  ),
  kind(
    'first global comment',
    'global_comment',
    'variant_annotations',
    async ({ api, coords: { chr, pos, ref, alt } }) =>
      edits(
        'global_comment',
        null,
        ['Ann', 'Ben'],
        (global_comment, expected) =>
          api.annotations.upsertGlobal(chr, pos, ref, alt, { global_comment }, BUILD, expected),
        async () => (await ok(api.annotations.getGlobal(chr, pos, ref, alt, BUILD)))?.global_comment
      )
  ),
  kind('comment on a case', 'content', 'case_comments', async ({ api, caseId }) => {
    const { id } = await ok(api.caseComments.create(caseId, 'Clinical Note', 'Before'))
    return edits(
      'content',
      'Before',
      ['Ann', 'Ben'],
      (content, expected) => api.caseComments.update(id, content, expected),
      async () => (await ok(api.caseComments.list(caseId))).find((c) => c.id === id)?.content
    )
  }),
  kind(
    'comment on a case: edited or deleted',
    'content',
    'case_comments',
    async ({ api, caseId }) => {
      const { id } = await ok(api.caseComments.create(caseId, 'Clinical Note', 'Before'))
      return {
        expected: { content: ['Before'] },
        saves: [
          (expected) => api.caseComments.update(id, 'Ann', expected),
          (expected) => api.caseComments.delete(id, expected)
        ],
        outcomes: ['Ann', null],
        stored: async () =>
          (await ok(api.caseComments.list(caseId))).find((c) => c.id === id)?.content ?? null
      }
    }
  ),
  kind(
    'first notes on a case',
    'notes',
    'case_metadata',
    caseMetadata('notes', null, ['Ann', 'Ben'])
  ),
  kind('sex of a case', 'sex', 'case_metadata', caseMetadata('sex', 'unknown', ['male', 'female'])),
  kind(
    'birth date of a case',
    'date_of_birth',
    'case_metadata',
    caseMetadata('date_of_birth', '2001-01-01', ['2002-02-02', '2003-03-03'])
  ),
  kind('data info of a case', 'platform', 'case_data_info', async ({ api, caseId }) =>
    edits(
      'platform',
      null,
      ['Panel', 'Exome'],
      (platform, expected) => api.caseMetadata.upsertDataInfo(caseId, { platform }, expected),
      async () => (await ok(api.caseMetadata.getDataInfo(caseId)))?.platform
    )
  ),
  kind('first external id', 'id_value', 'case_external_ids', async ({ api, caseId }) =>
    edits(
      'id_value',
      null,
      ['A-1', 'B-2'],
      (value, expected) => api.caseMetadata.upsertExternalId(caseId, 'LIMS', value, expected),
      async () =>
        (await ok(api.caseMetadata.listExternalIds(caseId))).find((e) => e.id_type === 'LIMS')
          ?.id_value
    )
  ),
  kind(
    'external id: changed or removed',
    'id_value',
    'case_external_ids',
    async ({ api, caseId }) => {
      await ok(api.caseMetadata.upsertExternalId(caseId, 'LIMS', 'A-0'))
      return {
        expected: { id_value: ['A-0'] },
        saves: [
          (expected) => api.caseMetadata.upsertExternalId(caseId, 'LIMS', 'A-1', expected),
          (expected) => api.caseMetadata.deleteExternalId(caseId, 'LIMS', expected)
        ],
        outcomes: ['A-1', null],
        stored: async () =>
          (await ok(api.caseMetadata.listExternalIds(caseId))).find((e) => e.id_type === 'LIMS')
            ?.id_value ?? null
      }
    }
  ),
  kind('status of an HPO term', 'status', 'case_hpo_terms', async ({ api, caseId }) => {
    const assign = (flags: object, expected?: ExpectedValues) =>
      api.caseMetadata.assignHpoTerm(caseId, 'HP:0001250', 'Seizure', flags, expected)
    await ok(assign({}))
    return {
      expected: { status: ['present'] },
      saves: [
        (expected) => assign({ key: true }, expected),
        (expected) => assign({ excluded: true }, expected)
      ],
      outcomes: ['key', 'excluded'],
      stored: async () => {
        const [term] = (await ok(api.caseMetadata.getFullMetadata(caseId))).hpoTerms
        if (term.excluded) return 'excluded'
        return term.key ? 'key' : 'present'
      }
    }
  }),
  kind('HPO term: status or removed', 'status', 'case_hpo_terms', async ({ api, caseId }) => {
    const assign = (flags: object, expected?: ExpectedValues) =>
      api.caseMetadata.assignHpoTerm(caseId, 'HP:0001250', 'Seizure', flags, expected)
    await ok(assign({}))
    return {
      expected: { status: ['present'] },
      saves: [
        (expected) => assign({ key: true }, expected),
        (expected) => api.caseMetadata.removeHpoTerm(caseId, 'HP:0001250', expected)
      ],
      outcomes: ['key', null],
      stored: async () => {
        const { hpoTerms } = await ok(api.caseMetadata.getFullMetadata(caseId))
        return hpoTerms.length === 0 ? null : 'key'
      }
    }
  }),
  kind('metric of a case', 'numeric_value', 'case_metrics', async ({ api, caseId, unique }) => {
    const { id } = await ok(api.caseMetrics.createDefinition(unique, 'numeric', 'x', 'qc'))
    return edits(
      'numeric_value',
      null,
      [10, 20],
      (value, expected) =>
        api.caseMetrics.upsert(caseId, id, { numeric_value: value } as never, expected),
      async () =>
        (await ok(api.caseMetrics.listForCase(caseId))).find((m) => m.metric_id === id)
          ?.numeric_value
    )
  }),
  kind(
    'metric: changed or removed',
    'numeric_value',
    'case_metrics',
    async ({ api, caseId, unique }) => {
      const { id } = await ok(api.caseMetrics.createDefinition(unique, 'numeric', 'x', 'qc'))
      const write = (value: number, expected?: ExpectedValues) =>
        api.caseMetrics.upsert(caseId, id, { numeric_value: value } as never, expected)
      await ok(write(1))
      return changedOrDeleted(
        { numeric_value: [1] },
        2,
        (expected) => write(2, expected),
        (expected) => api.caseMetrics.delete(caseId, id, expected),
        async () =>
          (await ok(api.caseMetrics.listForCase(caseId))).find((m) => m.metric_id === id)
            ?.numeric_value ?? null
      )
    }
  ),
  kind('group of cases', 'description', 'cohort_groups', async ({ api, unique }) => {
    const { id } = await ok(api.caseMetadata.createCohort(unique, 'Before'))
    return edits(
      'description',
      'Before',
      ['Ann', 'Ben'],
      (description, expected) => api.caseMetadata.updateCohort(id, { description }, expected),
      async () => (await ok(api.caseMetadata.listCohorts())).find((c) => c.id === id)?.description
    )
  }),
  kind('group of cases: changed or deleted', 'name', 'cohort_groups', async ({ api, unique }) => {
    const { id } = await ok(api.caseMetadata.createCohort(unique))
    return changedOrDeleted(
      { name: [unique] },
      `${unique}!`,
      (expected) => api.caseMetadata.updateCohort(id, { name: `${unique}!` }, expected),
      (expected) => api.caseMetadata.deleteCohort(id, expected),
      async () => (await ok(api.caseMetadata.listCohorts())).find((c) => c.id === id)?.name ?? null
    )
  }),
  kind('groups of a case', 'cohortIds', 'case_cohort_links', async ({ api, caseId, unique }) => {
    const ids: number[] = []
    for (const name of ['a', 'b']) {
      ids.push((await ok(api.caseMetadata.createCohort(`${unique} ${name}`))).id)
    }
    return {
      expected: { cohortIds: [[]] },
      saves: [
        (expected) => api.caseMetadata.setCohorts(caseId, [ids[0]], expected),
        (expected) => api.caseMetadata.setCohorts(caseId, [ids[1]], expected)
      ],
      outcomes: [[ids[0]], [ids[1]]],
      stored: async () =>
        (await ok(api.caseMetadata.getFullMetadata(caseId))).cohorts.map((c) => c.id)
    }
  }),
  kind('tags of a variant', 'tagIds', 'variant_tags', async (context) => {
    const { api, caseId, variantId, unique } = context
    const ids: number[] = []
    for (const name of ['a', 'b']) {
      ids.push((await ok(api.tags.create(`${unique} ${name}`, '#112233'))).id)
    }
    return {
      expected: { tagIds: [[]] },
      saves: [
        (expected) => api.tags.setVariantTags(caseId, variantId, [ids[0]], expected),
        (expected) => api.tags.setVariantTags(caseId, variantId, [ids[1]], expected)
      ],
      outcomes: [[ids[0]], [ids[1]]],
      stored: async () => (await ok(api.tags.getVariantTags(caseId, variantId))).map((t) => t.id)
    }
  }),
  kind('tag', 'color', 'tags', async ({ api, unique }) => {
    const { id } = await ok(api.tags.create(unique, '#000000'))
    return edits(
      'color',
      '#000000',
      ['#111111', '#222222'],
      (color, expected) => api.tags.update(id, { color }, expected),
      async () => (await ok(api.tags.list())).find((t) => t.id === id)?.color
    )
  }),
  kind('tag: changed or deleted', 'color', 'tags', async ({ api, unique }) => {
    const { id } = await ok(api.tags.create(unique, '#000000'))
    return {
      expected: { name: [unique], color: ['#000000'] },
      saves: [
        (expected) => api.tags.update(id, { color: '#111111' }, expected),
        (expected) => api.tags.delete(id, expected)
      ],
      outcomes: ['#111111', null],
      stored: async () => (await ok(api.tags.list())).find((t) => t.id === id)?.color ?? null
    }
  }),
  kind('filter preset or ranking', 'filterJson', 'filter_presets', async ({ api, unique }) => {
    const { id } = await ok(api.presets.create({ name: unique, filterJson: {} } as never))
    const write = (filterJson: object, expected?: ExpectedValues) =>
      api.presets.update(id, { filterJson } as never, expected)
    return edits(
      'filterJson',
      {},
      [{ geneSymbol: 'BRCA1' }, { geneSymbol: 'TTN' }],
      write,
      async () => (await ok(api.presets.list())).find((p) => p.id === id)?.filterJson
    )
  }),
  kind('filter preset: changed or deleted', 'name', 'filter_presets', async ({ api, unique }) => {
    const { id } = await ok(api.presets.create({ name: unique, filterJson: {} } as never))
    return changedOrDeleted(
      { name: [unique] },
      `${unique}!`,
      (expected) => api.presets.update(id, { name: `${unique}!` } as never, expected),
      (expected) => api.presets.delete(id, expected),
      async () => (await ok(api.presets.list())).find((p) => p.id === id)?.name ?? null
    )
  }),
  kind('genes of a panel', 'genes', 'panels', async ({ api, unique }) => {
    const { id } = await ok(api.panels.create({ name: unique }))
    const gene = (symbol: string, hgncId: string) => [{ hgncId, symbol }]
    return edits(
      'genes',
      [] as object[],
      [gene('BRCA1', 'HGNC:1100'), gene('TTN', 'HGNC:12403')],
      (genes, expected) => api.panels.update({ id, genes: genes as never }, expected),
      async () =>
        (await ok(api.panels.getGenes(id))).map(({ hgnc_id, symbol }) => ({
          hgncId: hgnc_id,
          symbol
        }))
    )
  }),
  kind('panel: changed or deleted', 'name', 'panels', async ({ api, unique }) => {
    const { id, updated_at } = await ok(api.panels.create({ name: unique }))
    return {
      expected: { name: [unique], updated_at: [updated_at] },
      saves: [
        (expected) => api.panels.update({ id, name: `${unique}!` }, expected),
        (expected) => api.panels.delete(id, expected)
      ],
      outcomes: [`${unique}!`, null],
      stored: async () => (await ok(api.panels.list())).find((p) => p.id === id)?.name ?? null
    }
  }),
  kind('gene list', 'genes', 'gene_lists', async ({ api, unique }) => {
    const { id } = await ok(api.geneLists.create(unique))
    return edits(
      'genes',
      [] as string[],
      [['BRCA1'], ['TTN']],
      (genes, expected) => api.geneLists.setGenes(id, genes, expected),
      () => ok(api.geneLists.getGenes(id))
    )
  }),
  kind('gene list: changed or deleted', 'genes', 'gene_lists', async ({ api, unique }) => {
    const { id } = await ok(api.geneLists.create(unique))
    return changedOrDeleted(
      { genes: [[]] },
      ['BRCA1'],
      (expected) => api.geneLists.setGenes(id, ['BRCA1'], expected),
      (expected) => api.geneLists.delete(id, expected),
      async () => {
        const isThere = (await ok(api.geneLists.list())).some((l) => l.id === id)
        return isThere ? await ok(api.geneLists.getGenes(id)) : null
      }
    )
  }),
  kind('members of a family', 'members', 'analysis_groups', async ({ api, caseId, unique }) => {
    const { id } = await ok(api.analysisGroups.create({ name: unique }))
    return edits(
      'members',
      [] as object[],
      [[member(caseId, 'proband')], [member(caseId, 'mother')]],
      (members, expected) => api.analysisGroups.update(id, { members } as never, expected),
      async () =>
        (await ok(api.analysisGroups.get(id))).members.map((m) => member(m.case_id, m.role))
    )
  }),
  kind('family: changed or deleted', 'name', 'analysis_groups', async ({ api, unique }) => {
    const { id } = await ok(api.analysisGroups.create({ name: unique }))
    return changedOrDeleted(
      { name: [unique] },
      `${unique}!`,
      (expected) => api.analysisGroups.update(id, { name: `${unique}!` } as never, expected),
      (expected) => api.analysisGroups.delete(id, expected),
      async () => (await ok(api.analysisGroups.list())).find((g) => g.id === id)?.name ?? null
    )
  }),
  kind('chosen transcript', 'transcript', 'variant_transcripts', async ({ api, variantId }) => {
    const insert = (transcript_id: string, expected?: ExpectedValues) =>
      api.transcripts.insertAndSwitch(variantId, { ...TRANSCRIPT, transcript_id }, expected)
    await ok(insert('NM_0'))
    return edits(
      'transcript',
      'NM_0',
      ['NM_1', 'NM_2'],
      insert,
      async () =>
        (await ok(api.transcripts.list(variantId))).find((t) => Boolean(t.is_selected))
          ?.transcript_id
    )
  })
]
