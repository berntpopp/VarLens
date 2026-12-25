import { computed, ref, watch, type Ref } from 'vue'
import { useQuery, useQueryCache } from '@pinia/colada'
import type { TranscriptAnnotation, TranscriptInsertRow } from '../../../shared/types/transcript'
import type { ExpectedValues } from '../../../shared/types/expected-values'
import type { IpcResult } from '../../../shared/types/errors'
import { useReadValue } from './read-values'
import { unwrapSaved } from './refused-saves'
import { queryApi } from '../queries/gate'
import { refetchAfterWrite } from '../queries/invalidation'
import { queryKeys } from '../queries/keys'
import { showSelectedTranscript, transcriptsQuery } from '../queries/transcripts'
import { formatError } from '../utils/ipc-result'

/**
 * The transcripts of one variant, and switching the selected one.
 *
 * Reads come from the query cache (`queries/transcripts.ts`) and follow the
 * variant passed in; `null` reads nothing. A switch resolves once the list has
 * been refetched.
 */
export function useTranscripts(
  variantId: Ref<number | null>,
  /** The transcript that the variant is shown with, also where the list has no selected one. */
  shownTranscript: () => string | null | undefined = () => undefined
) {
  const cache = useQueryCache()
  // While another variant loads, the previous list stays in place (flagged as
  // loading) so the details panel does not collapse and grow again.
  const {
    data,
    isPlaceholderData,
    asyncStatus,
    error: loadError
  } = useQuery(() => ({
    ...transcriptsQuery(variantId.value),
    placeholderData: (previous: TranscriptAnnotation[] | undefined) => previous
  }))
  const transcripts = computed<TranscriptAnnotation[]>(() =>
    variantId.value === null ? [] : (data.value ?? [])
  )
  const loading = computed(() => asyncStatus.value === 'loading')

  const writeError = ref<string | null>(null)
  watch(variantId, () => (writeError.value = null))
  const error = computed(
    () => writeError.value ?? (loadError.value === null ? null : formatError(loadError.value))
  )

  /** The choices on screen; undefined while none is known. */
  const shown = useReadValue(
    () => {
      const list = isPlaceholderData.value ? [] : transcripts.value
      const selected = list.find((row) => Boolean(row.is_selected))?.transcript_id
      const choices = [selected, shownTranscript()].filter((id) => id !== undefined)
      return choices.length === 0 ? undefined : choices
    },
    () => variantId.value
  )
  /** Another user may choose one as well: only a choice that could be read is replaced. */
  function expectedChoice(): ExpectedValues | undefined {
    const choices = shown.read()
    return choices && { transcript: choices }
  }

  /** Run a write for the current variant; false if it failed or none is selected. */
  async function write(
    transcriptId: string,
    run: (variantId: number) => Promise<IpcResult<unknown>>
  ): Promise<boolean> {
    const target = variantId.value
    if (target === null) return false
    const key = queryKeys.transcripts(target)
    try {
      await unwrapSaved(
        await run(target),
        'Another transcript was chosen meanwhile, so yours was not saved.',
        () => refetchAfterWrite(key)
      )
      if (variantId.value === target) shown.own(() => [transcriptId])
      await refetchAfterWrite(key)
      showSelectedTranscript(target, cache.getQueryData<TranscriptAnnotation[]>(key))
      return true
    } catch (e) {
      if (variantId.value === target) writeError.value = formatError(e)
      return false
    }
  }

  function switchTranscript(transcriptId: string): Promise<boolean> {
    return write(transcriptId, (target) =>
      queryApi().transcripts.switch(target, transcriptId, expectedChoice())
    )
  }

  function insertAndSwitch(transcript: TranscriptInsertRow): Promise<boolean> {
    return write(transcript.transcript_id, (target) =>
      queryApi().transcripts.insertAndSwitch(target, transcript, expectedChoice())
    )
  }

  return { transcripts, loading, error, switchTranscript, insertAndSwitch }
}
