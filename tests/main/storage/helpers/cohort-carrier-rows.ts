/** A model cohort (./cohort-carrier-model.ts) as database rows, for both backends. */
import type { ModelCohort } from './cohort-carrier-model'

type Cell = string | number | null
export interface TableRows {
  table: string
  columns: string
  rows: Cell[][]
}

/** The rows of a model cohort, in an order the foreign keys accept. */
export function tableRows({ cases, members, variants, global }: ModelCohort): TableRows[] {
  const annotation = (a: {
    starred: boolean
    comment: string | null
    acmg: string | null
  }): Cell[] => [a.starred ? 1 : 0, a.comment, a.acmg, 0, 0]
  return [
    {
      table: 'cases',
      columns: 'id, name, file_path, file_size, created_at, genome_build, import_status',
      rows: cases.map((c) => [
        ...[c.id, `C${c.id}`, `/tmp/${c.id}`, 0, 0, c.build],
        c.ready ? 'ready' : 'importing'
      ])
    },
    {
      table: 'case_metadata',
      columns: 'case_id, sex, created_at, updated_at',
      rows: cases.filter((c) => c.sex !== null).map((c) => [c.id, c.sex, 0, 0])
    },
    {
      table: 'analysis_groups',
      columns: 'id, name, group_type, created_at, updated_at',
      rows: [1, 2].map((id) => [id, `F${id}`, 'family', 0, 0])
    },
    {
      table: 'analysis_group_members',
      columns: 'group_id, case_id, role, affected_status',
      rows: members.map((m) => [m.group, m.caseId, m.role, m.affected])
    },
    {
      table: 'variants',
      columns:
        'id, case_id, chr, pos, ref, alt, variant_type, gene_symbol, gnomad_af, gt_num, gq, dp, ab, info_json',
      rows: variants.map((v) => [
        ...[v.id, v.caseId, v.chr, v.pos, v.ref, v.alt, v.type, v.gene, v.gnomad, v.gt],
        ...[v.gq, v.dp, v.ab, v.info === null ? null : JSON.stringify(v.info)]
      ])
    },
    {
      table: 'variant_sv',
      columns: 'variant_id, support',
      rows: variants.filter((v) => v.type === 'sv').map((v) => [v.id, v.support])
    },
    {
      table: 'variant_tags',
      columns: 'case_id, variant_id, tag_id, created_at',
      rows: variants.flatMap((v) => v.tags.map((tag) => [v.caseId, v.id, tag, 0]))
    },
    {
      table: 'case_variant_annotations',
      columns:
        'case_id, variant_id, starred, per_case_comment, acmg_classification, created_at, updated_at',
      rows: variants.flatMap((v) =>
        v.own === null ? [] : [[v.caseId, v.id, ...annotation(v.own)]]
      )
    },
    {
      table: 'variant_annotations',
      columns:
        'chr, pos, ref, alt, genome_build, starred, global_comment, acmg_classification, created_at, updated_at',
      rows: global.map((g) => [g.chr, g.pos, g.ref, g.alt, g.build, ...annotation(g)])
    }
  ]
}

/** Tables to empty before the next cohort; the others follow by foreign key. */
export const ROOT_TABLES = ['cases', 'analysis_groups', 'variant_annotations']

/** A cohort row as the model names it. */
export const keyOf = (row: object): string => {
  const { chr, pos, ref, alt, variant_type, genome_build } = row as Record<string, unknown>
  return [chr, pos, ref, alt, variant_type, genome_build].map(String).join(':')
}
