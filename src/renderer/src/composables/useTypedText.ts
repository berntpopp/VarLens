import { onMounted, onUnmounted, type Ref } from 'vue'

/** How long a closed dialog may stay in the page for its closing animation. */
export const EDITORS_GONE_MS = 400

const isVisible = (el: HTMLElement): boolean => el.checkVisibility?.() ?? true

interface Unsaved {
  root: Ref<HTMLElement | null>
  text: () => string | null
}
/** Of the editors that are mounted now. */
const unsavedEditors = new Set<Unsaved>()

/**
 * For an editor with more than text areas (an ACMG draft, say): its unsaved
 * state as text, null when nothing is unsaved. It stands for the text areas
 * inside `root` too.
 */
export function useUnsavedText(root: Ref<HTMLElement | null>, text: () => string | null): void {
  const editor: Unsaved = { root, text }
  onMounted(() => unsavedEditors.add(editor))
  onUnmounted(() => unsavedEditors.delete(editor))
}

/**
 * Remembers which text areas the user typed into, so that text can be handed
 * back when their editors are closed from outside, whichever component they
 * belong to.
 */
export function useTypedText(): { closeAndCollect: (close: () => void) => Promise<string[]> } {
  const typed = new Set<HTMLTextAreaElement>()
  const remember = (event: Event): void => {
    for (const el of typed) if (!el.isConnected) typed.delete(el)
    if (event.target instanceof HTMLTextAreaElement) typed.add(event.target)
  }
  onMounted(() => document.addEventListener('input', remember, true))
  onUnmounted(() => document.removeEventListener('input', remember, true))

  /** Runs `close` and returns the typed text of the editors that went away with it. */
  async function closeAndCollect(close: () => void): Promise<string[]> {
    const drafts = [...unsavedEditors].flatMap(({ root, text }) => {
      const el = root.value
      const unsaved = text()
      return el === null || unsaved === null || !isVisible(el) ? [] : [{ el, text: unsaved }]
    })
    const open = [
      ...drafts,
      ...[...typed]
        .filter((el) => el.isConnected && isVisible(el) && el.value.trim() !== '')
        .filter((el) => !drafts.some((draft) => draft.el.contains(el)))
        .map((el) => ({ el, text: el.value }))
    ]
    close()
    if (open.length === 0) return []
    await new Promise((resolve) => setTimeout(resolve, EDITORS_GONE_MS))
    return open.filter(({ el }) => !el.isConnected || !isVisible(el)).map(({ text }) => text)
  }

  return { closeAndCollect }
}
