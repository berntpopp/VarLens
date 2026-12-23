/**
 * A comment, or another field that is stored as text, being edited. The stored
 * comment may change meanwhile (another tab or user): untouched text is then
 * not saved, and changed text only once the user has seen the comment it
 * replaces. Until then both stay available.
 */
import { computed, ref, shallowRef } from 'vue'
import type { WindowAPI } from '../../../shared/types/api'
import type { AnnotationRow, AnnotationRowRef } from './annotation-cache'
import { NotSentError } from './annotation-messages'
import { readStoredAgain } from './useStoredAnnotation'

/** The comments the user has seen or typed; a save may replace only these. */
export type SeenComments = ReadonlySet<string | null>

const NOT_READ = 'The stored comment could not be loaded, so it was not changed. Try again.'
const CHANGED = 'This comment was changed meanwhile, so nothing was saved. Check the stored text.'

export function normalizedComment(text: string | null | undefined): string | null {
  const trimmed = text?.trim() ?? ''
  return trimmed === '' ? null : trimmed
}

/** Calls a save off when it would replace a comment the user has not seen. */
export async function requireSeenComment(
  api: WindowAPI,
  row: AnnotationRowRef,
  field: 'global_comment' | 'per_case_comment',
  seen: SeenComments
): Promise<void> {
  const stored: AnnotationRow | null = await readStoredAgain(api, row, NOT_READ)
  if (!seen.has(normalizedComment(stored?.[field]))) throw new NotSentError(CHANGED)
}

/** The same for another field: `stored` is what was read just now. */
export function requireSeenValue(what: string, stored: string | null, seen: SeenComments): void {
  if (seen.has(normalizedComment(stored))) return
  throw new NotSentError(`The stored ${what} changed meanwhile, so yours was not saved.`)
}

export function useCommentDraft(stored: () => string | null) {
  const text = ref('')
  const seen = shallowRef<SeenComments>(new Set())
  const storedText = computed(() => normalizedComment(stored()))
  const value = computed(() => normalizedComment(text.value))

  /** Nothing to save: as stored, or as it was when the editor opened. */
  const isUntouched = computed(
    () => value.value === storedText.value || (seen.value.size === 1 && seen.value.has(value.value))
  )

  return {
    text,
    value,
    seen,
    isUntouched,
    /** The stored comment is one the user has not seen, and the typed one would replace it. */
    isConflict: computed(() => !isUntouched.value && !seen.value.has(storedText.value)),
    open: (current: string | null = stored()): void => {
      text.value = current ?? ''
      seen.value = new Set([normalizedComment(current)])
    },
    /** The user has seen what is stored now, or saves the typed text. */
    markSeen: (comment: string | null): void => {
      seen.value = new Set([...seen.value, normalizedComment(comment)])
    }
  }
}
