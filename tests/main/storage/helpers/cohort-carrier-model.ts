/**
 * Small random cohorts, and the cohort view's carrier filters computed on them
 * by hand in JavaScript, straight from their definition (docs/features/filtering.md)
 * and without any SQL. The database tests compare both backends with this.
 */
import type { CohortSearchParams } from '../../../../src/shared/types/cohort'
import { genotypeCallKey, genotypeZygosity } from '../../../../src/shared/utils/genotype'
import { isInPAR } from '../../../../src/shared/utils/par-regions'

export interface ModelCase {
  id: number
  build: string
  ready: boolean
  sex: 'male' | 'female' | null
}
export interface ModelMember {
  group: number
  caseId: number
  role: 'proband' | 'father' | 'mother' | 'sibling' | 'other'
  affected: 'affected' | 'unaffected' | 'unknown'
}
interface Locus {
  chr: string
  pos: number
  ref: string
  alt: string
}
interface Annotation {
  starred: boolean
  comment: string | null
  acmg: string | null
}
export interface ModelVariant extends Locus {
  id: number
  caseId: number
  type: 'snv' | 'sv'
  gene: string | null
  gnomad: number
  gt: string | null
  gq: number | null
  dp: number | null
  ab: number | null
  info: { DP?: number; FLAG?: string } | null
  support: number | null
  tags: number[]
  own: Annotation | null
}
export interface ModelCohort {
  cases: ModelCase[]
  members: ModelMember[]
  variants: ModelVariant[]
  global: Array<Locus & Annotation & { build: string }>
}

/** Deterministic random numbers, so that a failing dataset can be run again. */
export function randomSource(seed: number): {
  next: () => number
  int: (n: number) => number
  chance: (p: number) => boolean
  pick: <T>(values: readonly T[]) => T
} {
  let state = seed
  const next = (): number => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const int = (n: number): number => Math.floor(next() * n)
  return { next, int, chance: (p) => next() < p, pick: (values) => values[int(values.length)] }
}
type Random = ReturnType<typeof randomSource>

const ACMG = ['Pathogenic', 'Benign', 'Uncertain significance'] as const
const GENOTYPES = ['0/1', '0/1', '0/1', '1/1', '1/1', '0|1', '1/.', '1', './.', '0/0', null]
/** Positions on chrX in both, one or none of the pseudoautosomal regions of the two builds. */
const X_POSITIONS = [5_000, 20_000, 100_000, 50_000_000]

function randomAnnotation(random: Random): Annotation {
  return {
    starred: random.chance(0.5),
    comment: random.pick([null, '', 'seen']),
    acmg: random.chance(0.5) ? random.pick(ACMG) : null
  }
}

function randomFamilies(random: Random, cases: ModelCase[]): ModelMember[] {
  const members: ModelMember[] = []
  const add = (group: number, index: number, role: ModelMember['role']): void => {
    const member = cases[index]
    if (member === undefined) return
    if (members.some((m) => m.group === group && m.caseId === member.id)) return
    const affected = random.pick(['affected', 'unaffected', 'unknown'] as const)
    members.push({ group, caseId: member.id, role, affected })
  }
  // Cases 0-3 are the first family, 3-6 the second: case 3 may belong to both.
  for (const [group, first] of [
    [1, 0],
    [2, 3]
  ]) {
    add(group, first, 'proband')
    if (random.chance(0.8)) add(group, first + 1, 'father')
    if (random.chance(0.8)) add(group, first + 2, 'mother')
    if (random.chance(0.6)) add(group, first + 3, random.pick(['sibling', 'other'] as const))
  }
  return members
}

export function randomCohort(seed: number): ModelCohort {
  const random = randomSource(seed)
  const cases: ModelCase[] = Array.from({ length: 7 }, (_, index) => ({
    id: index + 1,
    build: random.chance(0.85) ? 'GRCh38' : 'GRCh37',
    ready: random.chance(0.93),
    sex: random.pick(['male', 'female', null] as const)
  }))
  const loci = Array.from({ length: 7 }, (_, index) => {
    const onX = random.chance(0.35)
    return {
      chr: onX ? random.pick(['X', 'chrX']) : '1',
      pos: onX ? random.pick(X_POSITIONS) : 1000 + random.int(3),
      ref: 'A',
      alt: ['C', 'G', 'T'][index % 3],
      gene: random.pick(['GENE1', 'GENE1', 'GENE2', null]),
      gnomad: random.pick([0.001, 0.2])
    }
  }).filter(
    (locus, index, all) =>
      all.findIndex((o) => o.chr === locus.chr && o.pos === locus.pos && o.alt === locus.alt) ===
      index
  )
  const variants: ModelVariant[] = []
  for (const { id: caseId } of cases) {
    for (const locus of loci) {
      if (random.chance(0.35)) continue
      // Now and then a case has two rows for one variant, or one as another type.
      for (let copy = 0; copy < (random.chance(0.12) ? 2 : 1); copy++) {
        const type = random.chance(0.08) ? 'sv' : 'snv'
        variants.push({
          ...locus,
          id: variants.length + 1,
          caseId,
          type,
          gt: random.pick(GENOTYPES),
          gq: random.pick([null, 10, 40]),
          dp: random.pick([null, 5, 30]),
          ab: random.pick([null, 0.02, 0.5]),
          info: random.pick([null, { DP: 10 }, { DP: 50 }, { DP: 50, FLAG: 'yes' }]),
          support: type === 'sv' ? random.pick([null, 2, 20]) : null,
          tags: [1, 2, 3].filter(() => random.chance(0.2)),
          own: random.chance(0.4) ? randomAnnotation(random) : null
        })
      }
    }
  }
  const global = loci
    .filter(() => random.chance(0.3))
    .map(({ chr, pos, ref, alt }) => ({
      ...{ chr, pos, ref, alt },
      build: random.chance(0.8) ? 'GRCh38' : 'GRCh37',
      ...randomAnnotation(random)
    }))
  return { cases, members: randomFamilies(random, cases), variants, global }
}

/**
 * A random cohort whose children inherited most of their variants from one parent: left to
 * chance, only one cohort in 25 has a gene with a pair from both.
 */
export function randomFamilyCohort(seed: number): ModelCohort {
  const cohort = randomCohort(seed)
  const random = randomSource(seed + 500_000)
  let variants = [...cohort.variants]
  const at = (v: ModelVariant, caseId: number | undefined): ModelVariant[] =>
    variants.filter(
      (o) => o.caseId === caseId && o.chr === v.chr && o.pos === v.pos && o.alt === v.alt
    )
  for (const child of cohort.members.filter((m) => m.role === 'proband' || m.role === 'sibling')) {
    const parent = (role: string): number | undefined =>
      cohort.members.find((m) => m.group === child.group && m.role === role)?.caseId
    for (const variant of variants.filter((v) => v.caseId === child.caseId)) {
      if (random.chance(0.25)) continue
      const [giver, other] = random.chance(0.5) ? ['father', 'mother'] : ['mother', 'father']
      const without = at(variant, parent(other))
      const carriers = at(variant, parent(giver))
      variants = variants
        .filter((v) => !without.includes(v))
        .map((v) =>
          v === variant || carriers.includes(v) ? { ...v, gt: random.pick(['0/1', '0|1']) } : v
        )
      const caseId = parent(giver)
      if (caseId === undefined || carriers.length > 0) continue
      const id = Math.max(...variants.map((v) => v.id)) + 1
      variants.push({ ...variant, id, caseId, gt: '0/1', tags: [], own: null })
    }
  }
  return { ...cohort, variants }
}

/** The cohort without a case. */
export function withoutCase(cohort: ModelCohort, caseId: number): ModelCohort {
  return {
    ...cohort,
    cases: cohort.cases.filter((c) => c.id !== caseId),
    members: cohort.members.filter((m) => m.caseId !== caseId),
    variants: cohort.variants.filter((v) => v.caseId !== caseId)
  }
}

const MODES = [
  'homozygous',
  'heterozygous',
  'x_hemizygous',
  'candidate_compound_het',
  'de_novo',
  'autosomal_recessive',
  'compound_het',
  'autosomal_dominant',
  'x_recessive',
  'x_dominant'
]

/** Search terms with the genes that they find; `NOT` finds a row without a gene, too. */
const SEARCHES: Record<string, (gene: string | null) => boolean> = {
  gene1: (gene) => gene === 'GENE1',
  'GENE1 OR GENE2': (gene) => gene !== null,
  'NOT GENE1': (gene) => gene !== 'GENE1'
}

export function randomFilter(seed: number): CohortSearchParams {
  const random = randomSource(seed)
  const filter: CohortSearchParams = {}
  if (random.chance(0.35)) filter.tag_ids = random.pick([[1], [2, 3], [3]])
  if (random.chance(0.25)) filter.starred_only = true
  if (random.chance(0.15)) filter.has_comment = true
  if (random.chance(0.2)) filter.acmg_classifications = random.pick([['Pathogenic'], [...ACMG]])
  if (random.chance(0.7)) filter.annotation_scope = random.pick(['case', 'all'] as const)
  if (random.chance(0.75)) {
    filter.inheritance_modes = random.chance(0.75)
      ? [random.pick(MODES)]
      : [random.pick(MODES), random.pick(MODES)]
    if (random.chance(0.3)) filter.analysis_group_id = random.pick([1, 2])
    if (random.chance(0.3)) filter.de_novo_min_gq = 20
    if (random.chance(0.2)) filter.de_novo_min_dp = 10
    if (random.chance(0.2)) filter.de_novo_min_ab = 0.25
    if (random.chance(0.2)) filter.de_novo_max_parent_ab = 0.05
  }
  if (random.chance(0.2)) filter.gnomad_af_max = 0.01
  if (random.chance(0.2)) filter.search_term = random.pick(Object.keys(SEARCHES))
  if (random.chance(0.15)) filter.carrier_count_min = 2
  if (random.chance(0.15)) filter.genome_build = 'GRCh38'
  if (random.chance(0.15)) filter.variant_type = random.pick(['snv', 'sv'])
  if (random.chance(0.15)) filter.max_internal_af = 0.5
  const columns: NonNullable<CohortSearchParams['column_filters']> = {}
  if (random.chance(0.12)) columns['info.DP'] = { operator: '>=', value: 30 }
  if (random.chance(0.08)) columns['info.FLAG'] = { operator: '=', value: 'yes' }
  if (random.chance(0.05)) columns['sv.support'] = { operator: '>=', value: 10 }
  if (Object.keys(columns).length > 0) filter.column_filters = columns
  return filter
}

const sameLocus = (a: Locus, b: Locus): boolean =>
  a.chr === b.chr && a.pos === b.pos && a.ref === b.ref && a.alt === b.alt
const isCarrierRow = (gt: string | null): boolean =>
  gt === null || !['.', './.', '.|.'].includes(gt)
const isReference = (gt: string | null): boolean => gt !== null && ['0/0', '0|0', '0'].includes(gt)
const isHet = (row: ModelVariant): boolean => genotypeZygosity(row.gt) === 'het'
const isHom = (row: ModelVariant): boolean => genotypeZygosity(row.gt) === 'hom'

/** Keys (`chr:pos:ref:alt:type:build`) of the cohort rows that match, in no particular order. */
export function matchingRows(cohort: ModelCohort, filter: CohortSearchParams): string[] {
  const caseOf = new Map(cohort.cases.map((c) => [c.id, c]))
  const buildOf = (row: ModelVariant): string => caseOf.get(row.caseId)!.build
  const carriers = cohort.variants.filter(
    (row) => caseOf.get(row.caseId)!.ready && isCarrierRow(row.gt)
  )
  const keyOf = (row: ModelVariant): string =>
    [row.chr, row.pos, row.ref, row.alt, row.type, buildOf(row)].join(':')
  const carrierIds = new Map<string, Set<number>>()
  for (const row of carriers) {
    carrierIds.set(keyOf(row), (carrierIds.get(keyOf(row)) ?? new Set()).add(row.caseId))
  }
  /** Ready cases of the build that hold a row of the type, called or not. */
  const denominator = (row: ModelVariant): number =>
    cohort.cases.filter(
      (c) =>
        c.ready &&
        c.build === buildOf(row) &&
        cohort.variants.some((o) => o.caseId === c.id && o.type === row.type)
    ).length

  /** Filters on the cohort row itself. */
  const rowPasses = (row: ModelVariant): boolean => {
    const count = carrierIds.get(keyOf(row))!.size
    const filtersSv = filter.column_filters?.['sv.support'] !== undefined
    return (
      (filter.gnomad_af_max === undefined || row.gnomad <= filter.gnomad_af_max) &&
      (filter.search_term === undefined || SEARCHES[filter.search_term](row.gene)) &&
      (filter.carrier_count_min === undefined || count >= filter.carrier_count_min) &&
      (filter.genome_build === undefined || buildOf(row) === filter.genome_build) &&
      (filter.variant_type === undefined || row.type === filter.variant_type) &&
      (filter.max_internal_af === undefined ||
        count / denominator(row) <= filter.max_internal_af) &&
      (!filtersSv || row.type === 'sv')
    )
  }

  const annotated = (row: ModelVariant, has: (annotation: Annotation) => boolean): boolean => {
    if (row.own !== null && has(row.own)) return true
    if (filter.annotation_scope === 'case') return false
    return cohort.global.some((g) => sameLocus(g, row) && g.build === buildOf(row) && has(g))
  }

  /** Every carrier filter except inheritance, on one row of one carrier. */
  const carrierPasses = (row: ModelVariant): boolean => {
    const { tag_ids: tags, acmg_classifications: acmg, column_filters: columns } = filter
    return (
      (tags === undefined || row.tags.some((tag) => tags.includes(tag))) &&
      (filter.starred_only !== true || annotated(row, (a) => a.starred)) &&
      (filter.has_comment !== true || annotated(row, (a) => (a.comment ?? '') !== '')) &&
      (acmg === undefined || annotated(row, (a) => a.acmg !== null && acmg.includes(a.acmg))) &&
      (columns?.['info.DP'] === undefined || (row.info?.DP ?? 0) >= 30) &&
      (columns?.['info.FLAG'] === undefined || row.info?.FLAG === 'yes') &&
      (columns?.['sv.support'] === undefined || (row.support ?? 0) >= 10)
    )
  }
  const qualifying = carriers.filter((row) => rowPasses(row) && carrierPasses(row))

  const inheritance = inheritanceModel(cohort, filter, qualifying, buildOf)
  const matches = qualifying.filter(
    (row) =>
      filter.inheritance_modes === undefined ||
      filter.inheritance_modes.some((mode) => inheritance(mode, row))
  )
  return [...new Set(matches.map(keyOf))]
}

function inheritanceModel(
  cohort: ModelCohort,
  filter: CohortSearchParams,
  qualifying: ModelVariant[],
  buildOf: (row: ModelVariant) => string
): (mode: string, row: ModelVariant) => boolean {
  const onX = (row: ModelVariant): boolean => row.chr === 'X' || row.chr === 'chrX'
  const nonParX = (row: ModelVariant): boolean =>
    onX(row) && !isInPAR(row.chr, row.pos, buildOf(row))
  const sexOf = (row: ModelVariant): string | null =>
    cohort.cases.find((c) => c.id === row.caseId)!.sex
  const membersOf = (group: number): ModelMember[] =>
    cohort.members.filter((m) => m.group === group)
  const rowsOf = (member: ModelMember, at: Locus): ModelVariant[] =>
    cohort.variants.filter((v) => v.caseId === member.caseId && sameLocus(v, at))
  /** Rank of a member's call: 4 hom, 3 het, 2 haploid, 1 reference or no row, 0 not called. */
  const call = (member: ModelMember, at: Locus): number => {
    const rows = rowsOf(member, at)
    return rows.length === 0 ? 1 : Math.max(...rows.map((v) => Number(genotypeCallKey(v.gt)[0])))
  }
  const haploidMale = (row: ModelVariant): boolean =>
    onX(row) && (row.gt === '1' || (isHom(row) && sexOf(row) === 'male'))

  /** The families in which the carrier of `row` is judged as a child. */
  const families = (row: ModelVariant): number[] =>
    cohort.members
      .filter(
        (m) =>
          m.caseId === row.caseId &&
          (m.role === 'proband' || (m.role === 'sibling' && m.affected === 'affected')) &&
          (filter.analysis_group_id === undefined || m.group === filter.analysis_group_id)
      )
      .map((m) => m.group)
  const parents = (group: number, role?: 'father' | 'mother'): ModelMember[] =>
    membersOf(group).filter((m) => (role ? m.role === role : ['father', 'mother'].includes(m.role)))

  const { de_novo_min_gq: minGq, de_novo_min_dp: minDp } = filter
  const { de_novo_min_ab: minAb, de_novo_max_parent_ab: maxParentAb } = filter
  const deNovo = (row: ModelVariant, group: number): boolean => {
    if (!isHet(row) && row.gt !== '1' && !haploidMale(row)) return false
    if (minGq !== undefined && row.gq !== null && row.gq < minGq) return false
    if (minDp !== undefined && row.dp !== null && row.dp < minDp) return false
    if (minAb !== undefined && row.ab !== null && row.ab < minAb) return false
    if (parents(group, 'father').length === 0 || parents(group, 'mother').length === 0) return false
    return !parents(group)
      .flatMap((parent) => rowsOf(parent, row))
      .some(
        (v) =>
          !isReference(v.gt) ||
          (minGq !== undefined && v.gq !== null && v.gq < minGq) ||
          (minDp !== undefined && v.dp !== null && v.dp < minDp) ||
          (maxParentAb !== undefined && v.ab !== null && v.ab > maxParentAb)
      )
  }
  const segregates = (row: ModelVariant, group: number): boolean => {
    const others = membersOf(group).filter((m) => m.caseId !== row.caseId)
    const affected = others.filter((m) => m.affected === 'affected')
    return (
      affected.length > 0 &&
      affected.every((m) => call(m, row) !== 1) &&
      others.filter((m) => m.affected === 'unaffected').every((m) => call(m, row) <= 1)
    )
  }
  const originOf = (row: ModelVariant, group: number): 'father' | 'mother' | null => {
    const rows = (role: 'father' | 'mother'): ModelVariant[] =>
      parents(group, role).flatMap((parent) => rowsOf(parent, row))
    const carries = (role: 'father' | 'mother'): boolean =>
      rows(role).some((v) => genotypeZygosity(v.gt) !== null)
    const free = (role: 'father' | 'mother'): boolean => rows(role).every((v) => isReference(v.gt))
    if (carries('father') && free('mother')) return 'father'
    if (carries('mother') && free('father')) return 'mother'
    return null
  }

  const inFamily: Record<string, (row: ModelVariant, group: number) => boolean> = {
    de_novo: deNovo,
    autosomal_recessive: (row, group) =>
      isHom(row) && !nonParX(row) && parents(group).every((p) => [0, 3].includes(call(p, row))),
    autosomal_dominant: (row, group) => isHet(row) && !nonParX(row) && segregates(row, group),
    x_recessive: (row, group) =>
      nonParX(row) &&
      (row.gt === '1' || isHom(row)) &&
      parents(group, 'mother').every((m) => [0, 3].includes(call(m, row))) &&
      parents(group, 'father')
        .filter((f) => f.affected === 'unaffected')
        .every((f) => call(f, row) <= 1),
    x_dominant: (row, group) =>
      nonParX(row) && (isHet(row) || haploidMale(row)) && segregates(row, group),
    compound_het: (row, group) => {
      const origin = isHet(row) ? originOf(row, group) : null
      return (
        origin !== null &&
        row.gene !== null &&
        qualifying.some((other) => {
          if (other.caseId !== row.caseId || other.gene !== row.gene || !isHet(other)) return false
          const otherOrigin = originOf(other, group)
          return otherOrigin !== null && otherOrigin !== origin
        })
      )
    }
  }
  /** A mode says nothing about a family while a member it reads is not completely imported. */
  const canJudge = (mode: string, row: ModelVariant, group: number): boolean => {
    const isRead = ({ caseId, role, affected }: ModelMember): boolean => {
      if (mode.endsWith('_dominant')) return caseId !== row.caseId && affected !== 'unknown'
      if (mode === 'x_recessive' && role === 'father') return affected === 'unaffected'
      return role === 'father' || role === 'mother'
    }
    return membersOf(group)
      .filter(isRead)
      .every((member) => cohort.cases.find((c) => c.id === member.caseId)!.ready)
  }
  const alone: Record<string, (row: ModelVariant) => boolean> = {
    homozygous: isHom,
    heterozygous: isHet,
    x_hemizygous: (row) => onX(row) && (row.gt === '1' || (isHom(row) && sexOf(row) !== 'female')),
    candidate_compound_het: (row) =>
      isHet(row) &&
      row.gene !== null &&
      qualifying.some(
        (o) => o.caseId === row.caseId && o.gene === row.gene && isHet(o) && !sameLocus(o, row)
      )
  }
  return (mode, row) =>
    alone[mode]?.(row) ??
    families(row).some((group) => canJudge(mode, row, group) && inFamily[mode](row, group))
}
