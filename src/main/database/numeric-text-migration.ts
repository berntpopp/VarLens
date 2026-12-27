/**
 * SQLite schema v61: number columns hold numbers or NULL, never text.
 *
 * The columnar JSON import passed the cells of its number columns on as they
 * were, so an empty, `.` or joined (`0.1&0.2`) cell was stored as TEXT. SQLite
 * sorts any text above every number: "gnomAD AF <= x" hid such a variant, and
 * the cohort summary took the text as the highest CADD. Imports parse the cells
 * now. PostgreSQL has typed columns and cannot hold such a value.
 *
 * The REAL affinity of these columns converted every plain number on its way
 * in, so what is left as text needs a decision ({@link repairedNumber}). Where
 * the number does not tell all the text said, the text is kept in the variant's
 * `info_json` as `<column>_original_text`: the migration cannot be undone.
 */
import type Database from 'better-sqlite3-multiple-ciphers'

import { MARK_STALE_SQL, TOUCH_VARIANT_EDIT_SQL } from '../../shared/sql/cohort-summary-rebuild'
import { parseFiniteFloat } from '../import/numeric-value'
import { mainLogger } from '../services/MainLogger'
import { hasTable } from './contig-rename-sqlite'
import { withoutSearchTrigger } from './severity-rank-migration'

type Db = Database.Database

/** The number columns the columnar JSON import filled with unparsed cells. */
const AFFECTED_COLUMNS = {
  variants: ['gnomad_af', 'cadd', 'qual', 'hpo_sim_score'],
  variant_transcripts: ['hpo_sim_score']
} as const

type NumberColumn = (typeof AFFECTED_COLUMNS)['variants'][number]

/** `info_json` key that holds the text a column had before this migration. */
export const originalTextKey = (column: NumberColumn): string => `${column}_original_text`

const isBlank = (text: string): boolean => ['', '.'].includes(text.trim())

interface Repair {
  value: number | null
  /** The number says less than the text did. */
  lossy: boolean
}

/**
 * The number a stored text stands for.
 *
 * Joined numbers are the values of several records at one position. The highest
 * score is safe for a minimum filter, but the highest frequency may belong to
 * another allele and would hide a rare variant: differing frequencies are
 * unknown. A comma is a decimal comma only when it is the only one, and `1,234` may
 * still be a thousand: the text is kept.
 */
export function repairedNumber(column: NumberColumn, text: string): Repair {
  if (isBlank(text)) return { value: null, lossy: false }
  const trimmed = text.trim()
  if (/^\d+,\d+$/.test(trimmed)) return { value: Number(trimmed.replace(',', '.')), lossy: true }

  const numbers = trimmed
    .split('&')
    .filter((part) => !isBlank(part))
    .map(parseFiniteFloat)
  if (numbers.length === 0) return { value: null, lossy: false }
  if (numbers.includes(null)) return { value: null, lossy: true }
  const highest = Math.max(...(numbers as number[]))
  if (numbers.every((number) => number === highest)) return { value: highest, lossy: false }
  return { value: column === 'gnomad_af' ? null : highest, lossy: true }
}

/** `infoJson` with the given texts added; unchanged if it is no JSON object. */
function withOriginalTexts(infoJson: string | null, texts: Record<string, string>): string | null {
  if (infoJson === null || infoJson === '') return JSON.stringify(texts)
  try {
    const stored: unknown = JSON.parse(infoJson)
    if (stored === null || typeof stored !== 'object' || Array.isArray(stored)) return infoJson
    return JSON.stringify({ ...stored, ...texts })
  } catch {
    return infoJson
  }
}

/** Repair the text in number columns of `table`; the texts per column, none when nothing was written. */
function repairText(db: Db, table: keyof typeof AFFECTED_COLUMNS): Map<NumberColumn, Counts> {
  const counts = new Map<NumberColumn, Counts>()
  const stored = new Set(db.prepare(`SELECT name FROM pragma_table_info('${table}')`).pluck().all())
  // Bare legacy shapes (tests, early fragments) may lack the table or a column.
  const columns = AFFECTED_COLUMNS[table].filter((column) => stored.has(column))
  if (columns.length === 0) return counts
  const isText = columns.map((column) => `typeof(${column}) = 'text'`).join(' OR ')
  if (db.prepare(`SELECT 1 FROM ${table} WHERE ${isText} LIMIT 1`).get() === undefined) {
    return counts
  }

  db.function('v61_number', (name: unknown, text: unknown) => {
    const column = name as NumberColumn
    const { value, lossy } = repairedNumber(column, text as string)
    const count = counts.get(column) ?? { missing: 0, converted: 0, cleared: 0 }
    counts.set(column, count)
    count[value !== null ? 'converted' : lossy ? 'cleared' : 'missing']++
    return value
  })
  db.function('v61_info', { varargs: true }, (info: unknown, ...values: unknown[]) => {
    const lost = columns.flatMap((column, i) => {
      const text = values[i]
      const isLost = typeof text === 'string' && repairedNumber(column, text).lossy
      return isLost ? [[originalTextKey(column), text]] : []
    })
    return lost.length === 0
      ? info
      : withOriginalTexts(info as string | null, Object.fromEntries(lost))
  })
  const assignments = columns.map(
    (c) => `${c} = CASE WHEN typeof(${c}) = 'text' THEN v61_number('${c}', ${c}) ELSE ${c} END`
  )
  if (stored.has('info_json')) {
    assignments.push(`info_json = v61_info(info_json, ${columns.join(', ')})`)
  }
  const update = (): void =>
    void db.exec(`UPDATE ${table} SET ${assignments.join(', ')} WHERE ${isText}`)
  // None of these columns is part of the search index.
  if (table === 'variants') withoutSearchTrigger(db, update)
  else update()
  return counts
}

interface Counts {
  missing: number
  converted: number
  cleared: number
}

/** Counts only: the values are patient data. */
function logRepair(
  repaired: Record<keyof typeof AFFECTED_COLUMNS, Map<NumberColumn, Counts>>
): void {
  const perColumn = Object.entries(repaired).flatMap(([table, counts]) =>
    [...counts].map(
      ([column, c]) =>
        `${table}.${column} ${c.missing} missing, ${c.converted} converted, ${c.cleared} not convertible`
    )
  )
  if (perColumn.length === 0) return
  mainLogger.warn(`Repaired text in number columns: ${perColumn.join('; ')}`, 'database')
}

/** One transaction; a second run finds nothing to repair. */
export function migrateNumericText(db: Db): void {
  const repaired = db.transaction(() => {
    // Transcripts have no `info_json`, and neither the summary nor the column metadata reads them.
    const variant_transcripts = repairText(db, 'variant_transcripts')
    const variants = repairText(db, 'variants')
    if (variants.size > 0 && hasTable(db, 'cohort_summary_meta')) {
      db.exec(TOUCH_VARIANT_EDIT_SQL)
      db.exec(MARK_STALE_SQL)
    }
    return { variants, variant_transcripts }
  })()
  logRepair(repaired)
}
