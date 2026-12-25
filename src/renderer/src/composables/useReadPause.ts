/**
 * A button that replaces what somebody else stored stays off for a moment
 * after the text beside it appears or changes. A click aimed at what stood
 * there before (Save, or an older stored text) then does nothing.
 */
import { onScopeDispose, readonly, ref, watch, type Ref } from 'vue'

export const READ_PAUSE_MS = 600

/** `text`: what has to be read first; null while there is nothing to read. */
export function useReadPause(text: () => unknown): Readonly<Ref<boolean>> {
  const isOver = ref(false)
  let timer: ReturnType<typeof setTimeout> | undefined
  watch(
    text,
    (now) => {
      clearTimeout(timer)
      isOver.value = now === null
      if (now !== null) timer = setTimeout(() => (isOver.value = true), READ_PAUSE_MS)
    },
    { immediate: true }
  )
  onScopeDispose(() => clearTimeout(timer))
  return readonly(isOver)
}
