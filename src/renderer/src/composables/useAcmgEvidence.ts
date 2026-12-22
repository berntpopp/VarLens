import { ref, computed } from 'vue'
import type {
  AcmgEvidenceCode,
  AcmgEvidenceState,
  AcmgCode,
  AcmgClassification,
  EvidenceStrength
} from '../utils/acmg/types'
import { PATHOGENIC_CODES, getDefaultStrength } from '../utils/acmg/types'
import { calculateClassification } from '../utils/acmg/acmg-calculator'
import { generateSuggestions, type VariantAnnotationData } from '../utils/acmg/acmg-suggestions'
import { serializeEvidence, deserializeEvidence } from '../utils/acmg/acmg-serialization'
import { isKeptClassReason, keptClassReason } from '../../../shared/acmg/acmg-evidence'

export function useAcmgEvidence() {
  const pathogenicCodes = ref<AcmgEvidenceCode[]>([])
  const benignCodes = ref<AcmgEvidenceCode[]>([])
  const notes = ref('')
  const isOverride = ref(false)
  const overrideClassification = ref<AcmgClassification | null>(null)
  /** Required while the class overrides the evidence (#567). */
  const overrideReason = ref('')

  const classificationResult = computed(() =>
    calculateClassification(pathogenicCodes.value, benignCodes.value)
  )

  /** What decides the class: confirmed criteria with their strength, or an override. */
  const decision = computed(() =>
    JSON.stringify([
      [...pathogenicCodes.value, ...benignCodes.value]
        .filter((c) => c.confirmed)
        .map((c) => `${c.code}:${c.strength}`)
        .sort(),
      isOverride.value ? overrideClassification.value : null
    ])
  )
  /** The stored class, the decision it was saved with, and its reason unless the user can edit it. */
  const saved = ref({
    classification: null as AcmgClassification | null,
    decision: decision.value,
    reason: ''
  })
  /** The user took the class the criteria give instead of the saved one. */
  const useDerived = ref(false)
  /** A note edit keeps the saved class, whatever today's rules make of its criteria. */
  const keepsSavedClass = computed(
    () => !useDerived.value && decision.value === saved.value.decision
  )
  /** The class the criteria give, where it differs from the saved one that is kept. */
  const differingDerivedClass = computed(() => {
    const derived = classificationResult.value.classification
    return keepsSavedClass.value && !isOverride.value && derived !== saved.value.classification
      ? derived
      : null
  })

  /** Setting a class against the evidence takes the user's own reason (#567). */
  const overrideReasonMissing = computed(
    () =>
      isOverride.value &&
      overrideReason.value.trim() === '' &&
      !(keepsSavedClass.value && isKeptClassReason(saved.value.reason))
  )

  const effectiveClassification = computed(() => {
    if (keepsSavedClass.value) return saved.value.classification
    if (isOverride.value && overrideClassification.value) {
      return overrideClassification.value
    }
    return classificationResult.value.classification
  })

  function toggleCode(code: AcmgCode): void {
    const isPathogenic = (PATHOGENIC_CODES as readonly string[]).includes(code)
    const list = isPathogenic ? pathogenicCodes : benignCodes
    const index = list.value.findIndex((c) => c.code === code)

    if (index >= 0) {
      list.value.splice(index, 1)
    } else {
      list.value.push({
        code,
        strength: getDefaultStrength(code),
        auto_suggested: false,
        confirmed: true
      })
    }
  }

  function confirmSuggestion(code: AcmgCode): void {
    const isPathogenic = (PATHOGENIC_CODES as readonly string[]).includes(code)
    const list = isPathogenic ? pathogenicCodes : benignCodes
    const item = list.value.find((c) => c.code === code)
    if (item) {
      item.confirmed = true
    }
  }

  function setCodeStrength(code: AcmgCode, strength: EvidenceStrength): void {
    const isPathogenic = (PATHOGENIC_CODES as readonly string[]).includes(code)
    const list = isPathogenic ? pathogenicCodes : benignCodes
    const item = list.value.find((c) => c.code === code)
    if (item) {
      item.strength = strength
    }
  }

  function applySuggestions(data: VariantAnnotationData): void {
    const suggestions = generateSuggestions(data)
    // Scores can load between two runs: replace the earlier computational suggestion.
    const isStale = (c: AcmgEvidenceCode): boolean =>
      !c.confirmed && (c.code === 'PP3' || c.code === 'BP4')
    pathogenicCodes.value = pathogenicCodes.value.filter((c) => !isStale(c))
    benignCodes.value = benignCodes.value.filter((c) => !isStale(c))
    for (const suggestion of suggestions) {
      const isPathogenic = (PATHOGENIC_CODES as readonly string[]).includes(suggestion.code)
      const list = isPathogenic ? pathogenicCodes : benignCodes
      const existing = list.value.find((c) => c.code === suggestion.code)
      // PP3 and BP4 exclude each other: a confirmed one stands.
      const opposed =
        (suggestion.code === 'PP3' && benignCodes.value.some((c) => c.code === 'BP4')) ||
        (suggestion.code === 'BP4' && pathogenicCodes.value.some((c) => c.code === 'PP3'))
      if (!existing && !opposed) {
        list.value.push(suggestion)
      }
    }
  }

  function setOverride(classification: AcmgClassification | null): void {
    if (classification === null) {
      isOverride.value = false
      overrideClassification.value = null
      overrideReason.value = ''
    } else {
      isOverride.value = true
      overrideClassification.value = classification
    }
  }

  function loadState(jsonString: string | null): void {
    const state = deserializeEvidence(jsonString)
    if (state) {
      pathogenicCodes.value = state.pathogenic
      benignCodes.value = state.benign
      notes.value = state.notes
      isOverride.value = state.is_override
      // An automatic reason is not the user's: another class must not inherit it.
      overrideReason.value =
        state.is_override && !isKeptClassReason(state.override_reason) ? state.override_reason : ''
      if (state.is_override && state.calculated_classification) {
        overrideClassification.value = state.calculated_classification
      } else {
        overrideClassification.value = null
      }
    } else {
      reset()
    }
  }

  /** Load the stored evidence and the class stored with it. */
  function loadSaved(jsonString: string | null, classification: AcmgClassification | null): void {
    loadState(jsonString)
    const stored = deserializeEvidence(jsonString)?.override_reason ?? ''
    const reason = overrideReason.value === '' ? stored : ''
    saved.value = { classification, decision: decision.value, reason }
    useDerived.value = false
  }

  /** The draft made from `savedDecision` was stored with `classification`. */
  function markSaved(classification: AcmgClassification | null, savedDecision: string): void {
    saved.value = { ...saved.value, classification, decision: savedDecision }
    useDerived.value = false
  }

  /** Put an unsaved draft back over the stored evidence. */
  function loadDraft(jsonString: string, takesDerivedClass: boolean): void {
    loadState(jsonString)
    useDerived.value = takesDerivedClass
  }

  function reasonToStore(): string {
    const own = overrideReason.value.trim()
    if (isOverride.value && (own !== '' || overrideReasonMissing.value)) return own
    const derived = classificationResult.value.classification
    const classification = effectiveClassification.value
    // The write rule (#567) wants a reason for a class its criteria do not give.
    if (!isOverride.value && (derived === null || derived === classification)) return ''
    const reason = saved.value.reason.trim()
    return reason === '' || isKeptClassReason(reason)
      ? keptClassReason(classification, derived)
      : reason
  }

  function toState(): AcmgEvidenceState {
    return {
      pathogenic: [...pathogenicCodes.value],
      benign: [...benignCodes.value],
      notes: notes.value,
      classification_date: Date.now(),
      calculated_classification: effectiveClassification.value,
      is_override: isOverride.value,
      override_reason: reasonToStore()
    }
  }

  function serialize(): string {
    return serializeEvidence(toState())
  }

  function isCodeActive(code: AcmgCode): boolean {
    const isPathogenic = (PATHOGENIC_CODES as readonly string[]).includes(code)
    const list = isPathogenic ? pathogenicCodes.value : benignCodes.value
    return list.some((c) => c.code === code && c.confirmed)
  }

  function isCodeSuggested(code: AcmgCode): boolean {
    const isPathogenic = (PATHOGENIC_CODES as readonly string[]).includes(code)
    const list = isPathogenic ? pathogenicCodes.value : benignCodes.value
    return list.some((c) => c.code === code && c.auto_suggested && !c.confirmed)
  }

  function reset(): void {
    pathogenicCodes.value = []
    benignCodes.value = []
    notes.value = ''
    isOverride.value = false
    overrideClassification.value = null
    overrideReason.value = ''
  }

  return {
    pathogenicCodes,
    benignCodes,
    notes,
    isOverride,
    overrideClassification,
    overrideReason,
    overrideReasonMissing,
    classificationResult,
    effectiveClassification,
    toggleCode,
    confirmSuggestion,
    setCodeStrength,
    applySuggestions,
    setOverride,
    decision,
    differingDerivedClass,
    useDerived,
    loadState,
    loadSaved,
    loadDraft,
    markSaved,
    toState,
    serialize,
    isCodeActive,
    isCodeSuggested,
    reset
  }
}
