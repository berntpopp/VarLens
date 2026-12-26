/**
 * Pure helpers for ACMG classification undo (no Vue).
 *
 * An ACMG change is the highest-stakes write in VarLens. Every committed
 * change (quick class pick, row menu, evidence editor "Apply") gets an
 * undo snackbar that restores the exact previous state — classification
 * and, where the change carried evidence, the previous evidence JSON.
 */
import type { AcmgClassification } from '../../../../shared/config/domain.config'
import { evidenceKeepingClass } from './kept-class'

export interface AcmgState {
  classification: AcmgClassification | null
  /** Evidence JSON; `undefined` when the change did not touch evidence. */
  evidenceJson?: string | null
}

export interface AcmgUndoPlan {
  /** Snackbar text describing what was just saved. */
  message: string
  /**
   * The state to restore when the user clicks Undo: the previous one as it was.
   * Only where the write rule (#567) would refuse it (saved by older rules) it
   * also carries an automatic reason that says so.
   */
  restore: AcmgState
}

function sameEvidence(a: string | null | undefined, b: string | null | undefined): boolean {
  return (a ?? '') === (b ?? '')
}

/**
 * Builds the undo plan for a change from `previous` to `next`, or `null`
 * when nothing actually changed (no snackbar, nothing to undo).
 */
export function planAcmgUndo(previous: AcmgState, next: AcmgState): AcmgUndoPlan | null {
  const touchesEvidence = next.evidenceJson !== undefined
  const classChanged = previous.classification !== next.classification
  const evidenceChanged = touchesEvidence && !sameEvidence(previous.evidenceJson, next.evidenceJson)
  if (!classChanged && !evidenceChanged) return null

  let message: string
  if (!classChanged) message = 'ACMG evidence saved'
  else if (next.classification === null) message = 'ACMG classification cleared'
  else message = `Classified as ${next.classification}`

  const restore: AcmgState = {
    classification: previous.classification,
    ...(touchesEvidence
      ? {
          evidenceJson: evidenceKeepingClass(previous.classification, previous.evidenceJson ?? null)
        }
      : {})
  }
  return { message, restore }
}

/**
 * Names the saved and the new class when applying a draft would change it;
 * null when the saved class stays.
 */
export function describeClassChange(
  stored: AcmgClassification | null,
  next: AcmgClassification | null
): string | null {
  if (stored === next) return null
  return `Saved: ${stored ?? 'No classification'}. Applying sets: ${next ?? 'No classification'}.`
}

/** One-line description of an unsaved evidence draft for the confirm bar. */
export function summarizeAcmgDraft(draft: {
  classification: AcmgClassification | null
  netPoints: number
  codes: string[]
}): string {
  const verdict = draft.classification ?? 'No classification'
  const points = `${draft.netPoints} ${Math.abs(draft.netPoints) === 1 ? 'pt' : 'pts'}`
  const codes = draft.codes.length > 0 ? draft.codes.join(', ') : 'no criteria'
  return `${verdict} · ${points} · ${codes}`
}

type StoredCriterion = string | { code?: string; strength?: string; confirmed?: boolean }

/** The confirmed criteria of stored evidence, each with its strength. */
function confirmedCriteria(json: string | null): string[] {
  const parsed = parseEvidence(json)
  return [parsed?.pathogenic, parsed?.benign].flatMap((list) =>
    (Array.isArray(list) ? (list as StoredCriterion[]) : []).flatMap((c) => {
      if (typeof c === 'string') return [c]
      if (c.confirmed !== true || c.code === undefined) return []
      return [c.strength === undefined ? c.code : `${c.code} (${c.strength.replace(/_/g, ' ')})`]
    })
  )
}

/** For an open draft: what was stored by someone else since it was begun. */
export function describeStoredMeanwhile(
  classification: AcmgClassification | null,
  evidenceJson: string | null
): string {
  const criteria = confirmedCriteria(evidenceJson)
  const evidence = criteria.length > 0 ? `, with ${criteria.join(', ')}` : ''
  return `This variant was changed meanwhile. Stored now: ${classification ?? 'no classification'}${evidence}.`
}

/** A draft that cannot be saved any more, as text the user can copy. */
export function draftAsText(
  variant: string | undefined,
  summary: string,
  evidenceJson: string
): string {
  const parsed = parseEvidence(evidenceJson)
  const line = (label: string, value: unknown): string[] =>
    typeof value === 'string' && value.trim() !== '' ? [`${label}: ${value}`] : []
  return [
    ['ACMG classification', variant].filter(Boolean).join(' of '),
    summary,
    ...line('Criteria', confirmedCriteria(evidenceJson).join(', ')),
    ...line('Override reason', parsed?.override_reason),
    ...line('Notes', parsed?.notes)
  ].join('\n')
}

function parseEvidence(json: string | null | undefined): Record<string, unknown> | null {
  if (json === null || json === undefined || json === '') return null
  try {
    const parsed = JSON.parse(json) as unknown
    return parsed !== null && typeof parsed === 'object'
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

/**
 * Evidence JSON without volatile fields (`classification_date` is stamped
 * on every serialize), so "draft equals saved" compares content only.
 */
export function evidenceFingerprint(json: string | null | undefined): string {
  const parsed = parseEvidence(json)
  if (parsed === null) return ''
  const rest = { ...parsed }
  delete rest.classification_date
  return JSON.stringify(rest)
}

const hasConfirmed = (list: unknown): boolean =>
  Array.isArray(list) &&
  list.some((c) => typeof c === 'string' || (c as { confirmed?: unknown })?.confirmed === true)

/** True when confirmed criteria or an override decide the class (a note alone does not). */
export function hasDecidingAcmgEvidence(json: string | null | undefined): boolean {
  const parsed = parseEvidence(json)
  if (parsed === null) return false
  return (
    hasConfirmed(parsed.pathogenic) || hasConfirmed(parsed.benign) || parsed.is_override === true
  )
}

/** True when the stored evidence has confirmed criteria, notes or an override. */
export function hasMeaningfulAcmgEvidence(json: string | null | undefined): boolean {
  const notes = parseEvidence(json)?.notes
  return hasDecidingAcmgEvidence(json) || (typeof notes === 'string' && notes.trim() !== '')
}
