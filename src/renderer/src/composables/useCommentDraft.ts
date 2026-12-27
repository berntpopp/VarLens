/**
 * A comment, or another field that is stored as text, being edited. The stored
 * comment may change meanwhile (another tab or user): untouched text is then
 * not saved, and changed text only once the user has seen the comment it
 * replaces. Until then both stay available.
 */
import { computed, ref, shallowRef } from 'vue'
import { MAX_SEEN_VALUES } from '../../../shared/types/expected-values'

/** The comments the user has seen or typed; a save may replace only these. */
export type SeenComments = ReadonlySet<string | null>

export const COMMENT_CHANGED =
  'This comment was changed meanwhile, so nothing was saved. Check the stored text.'

/** The newest ones are enough: nobody has more versions of one text in view. */
export const expectedOf = <T>(seen: Iterable<T>): T[] => [...seen].slice(-MAX_SEEN_VALUES)

export function normalizedComment(text: string | null | undefined): string | null {
  const trimmed = text?.trim() ?? ''
  return trimmed === '' ? null : trimmed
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
