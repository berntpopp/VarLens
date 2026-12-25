/**
 * Filling the compound-het index (./compound-het-index-sql.ts), for both backends.
 *
 * The job shares the write lock of the cohort summary with imports, deletions and saves,
 * so it works in short steps with a pause after each. What is done is in the database:
 * a job that is stopped at any moment goes on there. Its steps, in this order:
 *
 * 1. Notes: forget the slots of changed cases and families, or everything when the rows of
 *    the summary were written anew.
 * 2. Take the bits of forgotten slots off the index; only then are their numbers free.
 * 3. Read the variants of a missing slot, a stretch of the genome at a time.
 * 4. Mark the twins, and let searches use the filled slots.
 */
import {
  bitOf,
  bitOr,
  COMPOUND_HET_CHANGES,
  COMPOUND_HET_MODES,
  COMPOUND_HET_SLOTS,
  SAME_LOCUS,
  SLOT_FILLING,
  summaryIdSql,
  wantedSlotsSql,
  wordOf,
  type CompoundHetTables
} from './compound-het-index-sql'
import { ALT_GT_SQL, HET_GT_SQL, notReferenceGtSql } from './genotype-dosage'

/** A slot whose variants are not all in the index. */
export interface UnfilledSlot {
  case_id: number | string
  group_id: number
  variant_count: number
  /** Its number, and where it is filled up to, once a part of it is. */
  slot: number | null
  filled_chr: string | null
  filled_pos: number | string | null
}

/** {@link UnfilledSlot}s of all modes. */
export function unfilledSlotsSql(tables: CompoundHetTables): string {
  const wanted = COMPOUND_HET_MODES.map((mode) => wantedSlotsSql(tables, mode))
  return `SELECT w.case_id, w.group_id, c.variant_count, sl.slot, sl.filled_chr, sl.filled_pos
      FROM (${wanted.join(' UNION ALL ')}) w
      JOIN ${tables.table('cases')} c ON c.id = w.case_id
      LEFT JOIN ${tables.table(COMPOUND_HET_SLOTS)} sl
        ON sl.case_id = w.case_id AND sl.group_id = w.group_id
      WHERE sl.slot IS NULL OR sl.stage = ${SLOT_FILLING}
      ORDER BY w.case_id, w.group_id`
}

/** Taking the bits of a forgotten slot off goes over the whole index, but so much faster. */
const VARIANTS_PER_ROW_LEFT = 10

/** About how many variant rows the job still has to read, and how many the cohort has. */
export interface CompoundHetGap {
  rowsLeft: number
  rowsInAll: number
}

/** One row: `rows_left` and `rows_in_all` of {@link CompoundHetGap}. */
export function gapSizeSql(tables: CompoundHetTables): string {
  const wanted = COMPOUND_HET_MODES.map((mode) => wantedSlotsSql(tables, mode))
  const [slots, changes, cases] = [COMPOUND_HET_SLOTS, COMPOUND_HET_CHANGES, 'cases'].map(
    tables.table
  )
  return `SELECT COALESCE(SUM(c.variant_count * CASE WHEN w.group_id = 0 THEN 1 ELSE 3 END), 0) + CASE
        WHEN EXISTS (
          SELECT 1 FROM ${slots} sl WHERE sl.case_id IS NULL OR EXISTS (
            SELECT 1 FROM ${changes} ch
            WHERE ch.case_id = sl.case_id OR (sl.group_id <> 0 AND ch.group_id = sl.group_id)
          )
        ) THEN (SELECT SUM(variant_count) / ${VARIANTS_PER_ROW_LEFT} FROM ${cases}) ELSE 0
      END AS rows_left, (SELECT COALESCE(SUM(variant_count), 0) FROM ${cases}) AS rows_in_all
      FROM (${wanted.join(' UNION ALL ')}) w
      JOIN ${cases} c ON c.id = w.case_id
      WHERE NOT EXISTS (
          SELECT 1 FROM ${slots} sl
          WHERE sl.case_id = w.case_id AND sl.group_id = w.group_id AND sl.stage > ${SLOT_FILLING}
        )
        OR EXISTS (
          SELECT 1 FROM ${changes} ch
          WHERE ch.case_id < 0 OR ch.case_id = w.case_id
             OR (w.group_id <> 0 AND ch.group_id = w.group_id)
        )`
}

/** A slot of a case alone, or of a child: its variants are looked up in both parents. */
type SlotKind = 'alone' | 'child'
const kindOf = ({ group_id }: UnfilledSlot): SlotKind => (group_id === 0 ? 'alone' : 'child')

/**
 * How many variants one step reads, and how many rows of the index or the summary a
 * statement goes over. SQLite cannot be interrupted in one, and whoever closes the database
 * waits for it.
 */
export type StepSize = Record<SlotKind, number> & { rows: number }

export interface CompoundHetBatch<T> {
  slots: T[]
  /** The next so many variants of the one slot; null: all of every slot. */
  variants: number | null
  /** What part of the variants that a step may read these are. */
  share: number
}

/** What to read next in one step: small slots together, or a part of a large one. */
export function nextBatch<T extends UnfilledSlot>(
  unfilled: readonly T[],
  size: StepSize
): CompoundHetBatch<T> {
  let share = 0
  const slots: T[] = []
  for (const slot of unfilled) {
    const next = share + slot.variant_count / size[kindOf(slot)]
    // A case without a count: nothing says how large it is.
    if (slot.slot !== null || slot.variant_count === 0 || next > 1) break
    slots.push(slot)
    share = next
  }
  if (slots.length > 0) return { slots, variants: null, share }
  return { slots: [unfilled[0]], variants: size[kindOf(unfilled[0])], share: 1 }
}

/** The locus of the last of the next `rows` of `from` (`v`), after the locus `after` (SQL of chr, pos): none at the last part. */
export function partEndSql(from: string, after: string | null, rows: number): string {
  return `SELECT v.chr, v.pos FROM ${from}
      ${after === null ? '' : `AND (v.chr, v.pos) > (${after})`}
      ORDER BY v.chr, v.pos LIMIT 1 OFFSET ${rows - 1}`
}

/** A stretch of the genome: after one locus, up to and including another; null: no limit. */
export interface GenomePart {
  after: string | null
  to: string | null
}

const inPartSql = (alias: string, { after, to }: GenomePart): string =>
  (after === null ? '' : ` AND (${alias}.chr, ${alias}.pos) > (${after})`) +
  (to === null ? '' : ` AND (${alias}.chr, ${alias}.pos) <= (${to})`)

/**
 * The index rows of the slots `targets` (slot, case_id, group_id) in `part`: who is het
 * where, and from whom each child has it. `summary_id` is NULL for a carrier whose summary
 * row is missing: the column does not take it, so an outdated summary is never indexed.
 */
export function compoundHetFillSql(
  tables: CompoundHetTables,
  targets: string,
  part: GenomePart
): string {
  const { dialect, table } = tables
  // SQLite then reads the variants of the targets, not the targets of each variant.
  const join = dialect === 'postgres' ? 'JOIN' : 'CROSS JOIN'
  const variants = table(dialect === 'postgres' ? 'variants_all' : 'variants')
  const inPart = (alias: string): string => inPartSql(alias, part)
  // PostgreSQL knows an array before it reads, and takes these cases from the index by case.
  const ofCases = (alias: string, cases: string): string =>
    dialect === 'postgres' ? ` AND ${alias}.case_id = ANY(ARRAY(${cases}))` : ''
  const members = table('analysis_group_members')
  const parents = `SELECT m.case_id FROM ${members} m
          WHERE m.role IN ('father', 'mother') AND m.group_id IN (SELECT t.group_id FROM ${targets} t)`
  const any = (role: string, condition: string): string =>
    `MAX(CASE WHEN agm.role = '${role}' AND ${condition} THEN 1 ELSE 0 END)`
  const from = (role: string, other: string): string =>
    `CASE WHEN ${any(role, `par.gt_num IN ${ALT_GT_SQL}`)} = 1
                AND ${any(other, notReferenceGtSql('par.gt_num'))} = 0
              THEN ${bitOf('t.slot', dialect)} ELSE 0 END`
  const columns = 'v.gene_symbol, v.chr, v.pos, v.ref, v.alt, v.variant_type'
  const isHet = `v.gt_num IN ${HET_GT_SQL} AND v.gene_symbol IS NOT NULL${inPart('v')}${ofCases(
    'v',
    `SELECT t.case_id FROM ${targets} t`
  )}`
  return `SELECT ${summaryIdSql('s', dialect)} AS summary_id, r.gene_symbol, ${wordOf('r.slot')} AS word,
        ${bitOr(tables, 'r.het')} AS het, ${bitOr(tables, 'r.paternal')} AS paternal,
        ${bitOr(tables, 'r.maternal')} AS maternal
      FROM (
        SELECT t.slot, t.case_id, ${columns}, ${bitOf('t.slot', dialect)} AS het, 0 AS paternal, 0 AS maternal
        FROM ${targets} t ${join} ${variants} v ON v.case_id = t.case_id
        WHERE t.group_id = 0 AND ${isHet}
        UNION ALL
        SELECT t.slot, t.case_id, ${columns}, 0, ${from('father', 'mother')}, ${from('mother', 'father')}
        FROM ${targets} t
        ${join} ${members} agm
          ON t.group_id <> 0 AND agm.group_id = t.group_id AND agm.role IN ('father', 'mother')
        ${join} ${variants} v ON v.case_id = t.case_id AND ${isHet}
        ${join} ${variants} par
          ON par.case_id = agm.case_id AND ${SAME_LOCUS('par', 'v')}${inPart('par')}${ofCases('par', parents)}
        GROUP BY t.slot, t.case_id, v.id, ${columns}
      ) r
      JOIN ${table('cases')} c ON c.id = r.case_id
      LEFT JOIN ${table('cohort_variant_summary')} s
        ON ${SAME_LOCUS('s', 'r')} AND s.variant_type = r.variant_type
       AND s.genome_build = c.genome_build${inPart('s')}
      WHERE r.het + r.paternal + r.maternal <> 0
      GROUP BY ${summaryIdSql('s', dialect)}, r.gene_symbol, ${wordOf('r.slot')}`
}

/**
 * Ids of the summary rows in `part` whose variant the summary has under another type as well.
 * Per locus, not per variant: a part ends between two of them.
 */
export function twinSummaryIdsSql(tables: CompoundHetTables, part?: GenomePart): string {
  const summary = tables.table('cohort_variant_summary')
  const locus = 'chr, pos, ref, alt, genome_build'
  return `SELECT ${summaryIdSql('s', tables.dialect)} AS id FROM ${summary} s JOIN (
        SELECT ${locus.replace(/\w+/g, 'p.$&')} FROM ${summary} p
        WHERE 1 = 1${part === undefined ? '' : inPartSql('p', part)}
        GROUP BY ${locus.replace(/\w+/g, 'p.$&')} HAVING COUNT(*) > 1
      ) d ON ${SAME_LOCUS('s', 'd')} AND s.genome_build = d.genome_build`
}

/**
 * Leaves the slots of the cases and families in `changes` (an SQL relation of case_id and
 * group_id) to nobody: their bits go next, from the beginning of the index.
 */
export function forgetSlotsSql({ table }: CompoundHetTables, changes: string): string {
  return `UPDATE ${table(COMPOUND_HET_SLOTS)} SET case_id = NULL, filled_chr = NULL, filled_pos = NULL
      WHERE case_id IN (SELECT ch.case_id FROM ${changes} ch)
         OR (group_id <> 0 AND (
           group_id IN (SELECT ch.group_id FROM ${changes} ch)
           OR group_id IN (
             SELECT m.group_id FROM ${table('analysis_group_members')} m
             JOIN ${changes} ch ON ch.case_id = m.case_id
           )
         ))`
}

/** The bits of forgotten slots in each block: word, bits. */
export function forgottenBitsSql(tables: CompoundHetTables): string {
  const { dialect, table } = tables
  return `SELECT ${wordOf('sl.slot')} AS word, ${bitOr(tables, bitOf('sl.slot', dialect))} AS bits
      FROM ${table(COMPOUND_HET_SLOTS)} sl WHERE sl.case_id IS NULL GROUP BY ${wordOf('sl.slot')}`
}

/** The lowest `count` slot numbers that are not `taken`: few blocks, most of them full. */
export function freeSlotNumbers(taken: readonly number[], count: number): number[] {
  const used = new Set(taken)
  const free: number[] = []
  for (let slot = 0; free.length < count; slot++) if (!used.has(slot)) free.push(slot)
  return free
}

/** What a step of the job has done. */
export interface CompoundHetStep {
  /** Nothing is left to do, or to do now: the summary waits for its rebuild. */
  done: boolean
  /** Another writer has the lock. */
  busy?: boolean
  /** How long it held the lock to store what it had read. */
  stored?: { batch: CompoundHetBatch<UnfilledSlot>; lockedMs: number }
}

const FIRST_VARIANTS = 20_000
const ROWS_PER_STATEMENT = 50_000
const [MIN_VARIANTS, MAX_VARIANTS] = [2_000, 200_000]
/** Hold the lock for so long: a save that waits for it is then not noticed. */
const LOCK_AIM_MS = 250
const BUSY_PAUSE_MS = 1_000

/**
 * Runs `step` until all is done. The pause after each is longer than the time between two
 * attempts of a writer that waits for the lock, so every one gets it. The next step reads
 * more or fewer variants, by the time that this one took: a slow disk holds nobody up
 * either. Returns whether something was done and nothing is left; false after `stop`.
 */
export async function runCompoundHetSteps(
  step: (size: StepSize) => Promise<CompoundHetStep>,
  pauseMs: number,
  stop?: AbortSignal
): Promise<boolean> {
  const size: StepSize = { alone: FIRST_VARIANTS, child: FIRST_VARIANTS, rows: ROWS_PER_STATEMENT }
  for (let steps = 0; ; steps++) {
    const { done, stored, busy } = await step(size)
    if (done) return steps > 0
    if (stop?.aborted === true) return false
    if (stored !== undefined) {
      const { batch, lockedMs } = stored
      const factor = Math.min(1.5, (LOCK_AIM_MS * batch.share) / Math.max(1, lockedMs))
      for (const kind of new Set(batch.slots.map(kindOf))) {
        const next = Math.round(size[kind] * factor)
        size[kind] = Math.min(MAX_VARIANTS, Math.max(MIN_VARIANTS, next))
      }
    }
    await new Promise((resolve) => {
      setTimeout(resolve, busy === true ? BUSY_PAUSE_MS : pauseMs)
      stop?.addEventListener('abort', resolve, { once: true })
    })
  }
}
