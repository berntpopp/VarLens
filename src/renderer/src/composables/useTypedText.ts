import { onMounted, onUnmounted, type Ref } from 'vue'

/** How long a closed dialog may stay in the page for its closing animation. */
export const EDITORS_GONE_MS = 400

const isVisible = (el: HTMLElement): boolean => el.checkVisibility?.() ?? true

interface Unsaved {
  root: Readonly<Ref<HTMLElement | null>>
  text: () => string | null
}
/** Of the editors that are mounted now. */
const unsavedEditors = new Set<Unsaved>()

/**
 * For an editor with more than text areas (an ACMG draft, say): its unsaved
 * state as text, null when nothing is unsaved. It stands for the fields
 * inside `root` too.
 */
export function useUnsavedText(root: Unsaved['root'], text: Unsaved['text']): void {
  const editor: Unsaved = { root, text }
  onMounted(() => unsavedEditors.add(editor))
  onUnmounted(() => unsavedEditors.delete(editor))
}

type TextField = HTMLTextAreaElement | HTMLInputElement
interface OpenText {
  el: HTMLElement
  text: string
}

/** Never a password. A field outside a dialog filters or searches; nothing of it is lost. */
const isDialogInput = (el: EventTarget | null): el is HTMLInputElement =>
  el instanceof HTMLInputElement &&
  ['text', 'number', 'date'].includes(el.type) &&
  el.closest('.v-dialog') !== null

function withLabel(el: HTMLInputElement): string {
  const label = el.labels?.[0]?.textContent?.trim() ?? el.getAttribute('aria-label') ?? ''
  return label === '' ? el.value : `${label}: ${el.value}`
}

/**
 * Remembers which fields the user typed into, so that text can be handed
 * back when their editors are closed from outside, whichever component they
 * belong to.
 */
export function useTypedText(): {
  /** What was typed and is still on screen, also in the fields of open dialogs. */
  collect: () => string[]
  closeAndCollect: (close: () => void) => Promise<string[]>
} {
  const typed = new Set<TextField>()
  const remember = (event: Event): void => {
    for (const el of typed) if (!el.isConnected) typed.delete(el)
    const { target } = event
    if (target instanceof HTMLTextAreaElement || isDialogInput(target)) typed.add(target)
  }
  onMounted(() => document.addEventListener('input', remember, true))
  onUnmounted(() => document.removeEventListener('input', remember, true))

  function openTexts(): OpenText[] {
    const drafts = [...unsavedEditors].flatMap(({ root, text }) => {
      const el = root.value
      const unsaved = text()
      return el === null || unsaved === null || !isVisible(el) ? [] : [{ el, text: unsaved }]
    })
    return [
      ...drafts,
      ...[...typed]
        .filter((el) => el.isConnected && isVisible(el) && el.value.trim() !== '')
        .filter((el) => !drafts.some((draft) => draft.el.contains(el)))
        .map((el) => ({ el, text: el instanceof HTMLInputElement ? withLabel(el) : el.value }))
    ]
  }

  /** Runs `close` and returns the typed text of the editors that went away with it. */
  async function closeAndCollect(close: () => void): Promise<string[]> {
    const open = openTexts()
    close()
    if (open.length === 0) return []
    await new Promise((resolve) => setTimeout(resolve, EDITORS_GONE_MS))
    return open.filter(({ el }) => !el.isConnected || !isVisible(el)).map(({ text }) => text)
  }

  return { collect: () => openTexts().map(({ text }) => text), closeAndCollect }
}
