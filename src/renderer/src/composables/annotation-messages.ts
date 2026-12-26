/** What users read about a save that was called off or answered late. */
import type { AnnotationRow } from './annotation-cache'
import type { LateOutcome } from './annotation-writes'

const MAX_COMMENT_CHARS = 60

/** A save that was called off before it was sent; the message is for the user. */
export class NotSentError extends Error {}

/** The stored fields in words, e.g. "Pathogenic" or "no comment". */
export function describeStored(row: AnnotationRow): string {
  const parts: string[] = []
  if ('acmg_classification' in row) parts.push(row.acmg_classification ?? 'no ACMG class')
  else if ('acmg_evidence' in row) {
    parts.push(typeof row.acmg_evidence === 'string' ? 'ACMG evidence' : 'no ACMG evidence')
  }
  if ('starred' in row) parts.push(row.starred === 1 ? 'starred' : 'not starred')
  for (const field of ['per_case_comment', 'global_comment'] as const) {
    if (!(field in row)) continue
    const text = row[field] ?? ''
    const isLong = text.length > MAX_COMMENT_CHARS
    parts.push(
      text === '' ? 'no comment' : `"${text.slice(0, MAX_COMMENT_CHARS)}${isLong ? '…' : ''}"`
    )
  }
  return parts.join(', ')
}

/** Replaces the message that a save was not answered. */
export function lateMessage({ kind, stored }: LateOutcome): [text: string, type: string] {
  return kind === 'saved'
    ? [`Saved after all: ${describeStored(stored)}`, 'success']
    : [
        `An earlier change arrived after your last one and replaced it. Stored now: ${describeStored(stored)}. Please check it.`,
        'error'
      ]
}
