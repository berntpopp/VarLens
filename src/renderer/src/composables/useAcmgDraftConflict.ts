/**
 * An open ACMG draft, and what is stored by now: another user may have applied
 * other criteria or another class since the draft was begun. The panel then
 * says so before the draft replaces that.
 */
import { computed, ref, type ComputedRef, type Ref } from 'vue'
import type { AcmgClassification } from '../../../shared/config/domain.config'
import { describeStoredMeanwhile, evidenceFingerprint } from '../utils/acmg/acmg-undo'

export function useAcmgDraftConflict(
  stored: Readonly<{
    storedClassification: AcmgClassification | null
    evidenceJson: string | null
  }>,
  /** The class applying the draft would set; undefined without a draft. */
  drafted: () => AcmgClassification | null | undefined,
  isSaving: Ref<boolean>
): {
  /** What applying the draft would replace unseen, in words; null when nothing. */
  conflict: ComputedRef<string | null>
  /** Call before a draft is begun, with nothing unsaved yet. */
  noteStored: () => void
} {
  const evidence = computed(() => evidenceFingerprint(stored.evidenceJson))
  const seen = ref({ classification: stored.storedClassification, evidence: evidence.value })

  const conflict = computed(() => {
    // While it is being saved, the draft itself is shown as stored.
    const next = drafted()
    if (next === undefined || isSaving.value) return null
    const { storedClassification: classification, evidenceJson } = stored
    const isClassReplaced = classification !== seen.value.classification && classification !== next
    if (evidence.value === seen.value.evidence && !isClassReplaced) return null
    return describeStoredMeanwhile(classification, evidenceJson)
  })

  return {
    conflict,
    noteStored: () => {
      seen.value = { classification: stored.storedClassification, evidence: evidence.value }
    }
  }
}
