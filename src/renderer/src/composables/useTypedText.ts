import { onMounted, onUnmounted } from 'vue'

/** How long a closed dialog may stay in the page for its closing animation. */
export const EDITORS_GONE_MS = 400

const isVisible = (el: HTMLElement): boolean => el.checkVisibility?.() ?? true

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
    const open = [...typed]
      .filter((el) => el.isConnected && isVisible(el) && el.value.trim() !== '')
      .map((el) => ({ el, text: el.value }))
    close()
    if (open.length === 0) return []
    await new Promise((resolve) => setTimeout(resolve, EDITORS_GONE_MS))
    return open.filter(({ el }) => !el.isConnected || !isVisible(el)).map(({ text }) => text)
  }

  return { closeAndCollect }
}
