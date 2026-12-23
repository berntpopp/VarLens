<template>
  <div ref="rootRef" class="acmg-classification-panel">
    <AcmgSummaryBar
      :effective-classification="effectiveClassification"
      :classification-result="classificationResult"
      :is-override="isOverride"
      :override-classification="overrideClassification"
      :show-auto-suggest="!!variantData"
      :has-active-codes="activeCodes.length > 0"
      @auto-suggest="handleAutoSuggest"
      @override="handleOverride"
    />

    <!-- Older rules, or a class set by hand: the saved class is kept until someone decides -->
    <v-alert
      v-if="differingDerivedClass !== null"
      type="info"
      variant="tonal"
      density="compact"
      class="text-body-small mb-3"
      data-testid="acmg-kept-class"
    >
      The saved class is {{ storedClassification ?? 'not set' }}, but by the current rules these
      criteria give {{ differingDerivedClass }}. The saved class stays until you change a criterion,
      its strength or the class.
      <v-btn
        size="small"
        variant="text"
        class="px-1"
        data-testid="acmg-use-derived"
        @click="handleUseDerived"
      >
        Use {{ differingDerivedClass }}
      </v-btn>
    </v-alert>

    <!-- A class set against the evidence is saved only with a reason (#567) -->
    <v-textarea
      v-if="isOverride"
      v-model="overrideReason"
      label="Override reason (required)"
      variant="outlined"
      density="compact"
      rows="1"
      auto-grow
      class="text-caption mb-3"
      data-testid="acmg-override-reason"
      :error-messages="overrideReasonMissing ? OVERRIDE_REASON_REQUIRED : []"
      @update:model-value="emitChange"
    />

    <!-- Pathogenic Criteria Section -->
    <AcmgEvidenceGrid
      title="Pathogenic criteria"
      type="pathogenic"
      :total-points="classificationResult.pathogenicPoints"
      chip-color="error"
      points-prefix="+"
      :groups="pathogenicGroups"
      :all-codes="allEvidenceCodes"
      :is-code-active="isCodeActive"
      :is-code-suggested="isCodeSuggested"
      @code-click="handleCodeClick"
    />

    <!-- Benign Criteria Section -->
    <AcmgEvidenceGrid
      title="Benign criteria"
      type="benign"
      :total-points="classificationResult.benignPoints"
      chip-color="success"
      points-prefix="-"
      :groups="benignGroups"
      :all-codes="allEvidenceCodes"
      :is-code-active="isCodeActive"
      :is-code-suggested="isCodeSuggested"
      @code-click="handleCodeClick"
    />

    <!-- Strength Override for Active Codes -->
    <div v-if="activeCodes.length > 0" class="mb-3">
      <div class="text-caption font-weight-bold mb-1">Active evidence</div>
      <div class="d-flex flex-wrap ga-1">
        <template v-for="entry in activeCodes" :key="entry.code">
          <v-chip
            :color="ACMG_STRENGTH_COLORS[entry.strength]"
            size="small"
            label
            closable
            @click:close="
              () => {
                toggleCode(entry.code)
                emitChange()
              }
            "
          >
            {{ entry.code }}
            <span class="ml-1 text-caption opacity-70">
              {{ getStrengthPoints(entry.strength) }}pt
            </span>
            <v-menu location="bottom" :close-on-content-click="true">
              <template #activator="{ props: menuProps }">
                <button
                  v-bind="menuProps"
                  type="button"
                  class="inline-icon-btn ml-1"
                  :aria-label="`Change ${entry.code} strength`"
                  @click.stop
                >
                  <v-icon size="x-small" :icon="mdiChevronDown" />
                </button>
              </template>
              <v-list density="compact" nav>
                <v-list-item
                  v-for="opt in strengthOptionsFor(entry.code)"
                  :key="opt.value"
                  :active="entry.strength === opt.value"
                  @click="handleStrengthChange(entry.code, opt.value)"
                >
                  <v-list-item-title class="text-caption">
                    {{ opt.label }} ({{ opt.points }} pts)
                  </v-list-item-title>
                </v-list-item>
              </v-list>
            </v-menu>
          </v-chip>
          <v-chip
            v-if="entry.code === 'PM2'"
            size="x-small"
            variant="tonal"
            :color="entry.strength === 'supporting' ? 'info' : 'warning'"
            class="ml-1 text-caption cursor-pointer"
            @click="
              handleStrengthChange(
                entry.code,
                entry.strength === 'supporting' ? 'moderate' : 'supporting'
              )
            "
          >
            ClinGen SVI:
            {{ entry.strength === 'supporting' ? 'Supporting (1pt)' : 'Moderate (2pt)' }}
            <v-tooltip activator="parent" location="top">
              ClinGen SVI 2020 recommends PM2 at Supporting (1pt) for rarity. Click to toggle
              between Supporting and Moderate.
            </v-tooltip>
          </v-chip>
        </template>
      </div>
    </div>

    <!-- Notes -->
    <v-textarea
      v-model="notes"
      placeholder="Evidence notes..."
      variant="outlined"
      density="compact"
      rows="1"
      auto-grow
      hide-details
      class="text-caption"
      @update:model-value="emitChange"
      @blur="emitChange"
    />

    <!-- Confirm step: evidence edits stay a draft until applied -->
    <div
      v-if="pending !== null"
      class="acmg-apply-bar d-flex align-center flex-wrap ga-2 mt-3 pa-2"
      role="region"
      aria-label="Unsaved ACMG changes"
      data-testid="acmg-apply-bar"
    >
      <span class="text-body-small flex-grow-1">
        <strong v-if="conflict !== null" class="d-block" role="alert" data-testid="acmg-conflict">
          {{ conflict }}
        </strong>
        <strong>Unsaved:</strong> {{ pendingSummary }}
        <span v-if="classChange !== null" class="d-block" data-testid="acmg-class-change">
          {{ classChange }}
        </span>
      </span>
      <v-btn size="small" variant="text" data-testid="acmg-discard" @click="discardPending">
        {{ conflict === null ? 'Discard' : 'Keep what is stored' }}
      </v-btn>
      <v-btn
        size="small"
        color="primary"
        variant="flat"
        data-testid="acmg-apply"
        :disabled="overrideReasonMissing"
        @click="applyPending"
      >
        {{ conflict === null ? 'Apply classification' : 'Replace with mine' }}
      </v-btn>
    </div>

    <!-- Asked before the selection moves off a variant with an unsaved draft -->
    <v-dialog
      :model-value="leavePrompt"
      max-width="420"
      persistent
      aria-labelledby="acmg-leave-title"
      @keydown="onLeaveKeydown"
    >
      <v-card data-testid="acmg-leave-prompt">
        <v-card-title id="acmg-leave-title">Unsaved ACMG changes</v-card-title>
        <v-card-text>
          {{ pendingSummary }} has not been applied. Apply it before leaving this variant?
          <strong v-if="conflict !== null" class="d-block mt-2">{{ conflict }}</strong>
          <strong v-if="classChange !== null" class="d-block mt-2">{{ classChange }}</strong>
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn data-testid="acmg-leave-cancel" @click="answerLeave('cancel')">Cancel</v-btn>
          <v-btn data-testid="acmg-leave-discard" @click="answerLeave('discard')">Discard</v-btn>
          <v-btn
            color="primary"
            variant="flat"
            data-testid="acmg-leave-apply"
            @click="answerLeave('apply')"
          >
            Apply
          </v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>
  </div>
</template>

<script setup lang="ts">
import { computed, inject, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { AppStateKey } from '../composables/useAppState'
import {
  describeClassChange,
  draftAsText,
  evidenceFingerprint,
  hasMeaningfulAcmgEvidence,
  summarizeAcmgDraft
} from '../utils/acmg/acmg-undo'
import { useAcmgDraftConflict } from '../composables/useAcmgDraftConflict'
import { useUnsavedText } from '../composables/useTypedText'
import { ACMG_STRENGTH_COLORS, type AcmgClassification } from '../../../shared/config/domain.config'
import type { AcmgCode, EvidenceStrength, AcmgEvidenceCode } from '../utils/acmg/types'
import {
  PATHOGENIC_CODES,
  BENIGN_CODES,
  strengthOptionsFor,
  EVIDENCE_POINTS
} from '../utils/acmg/types'
import type { VariantAnnotationData } from '../utils/acmg/acmg-suggestions'
import { useAcmgEvidence } from '../composables/useAcmgEvidence'
import { OVERRIDE_REASON_REQUIRED } from '../../../shared/acmg/acmg-evidence'
import AcmgSummaryBar from './acmg/AcmgSummaryBar.vue'
import AcmgEvidenceGrid from './acmg/AcmgEvidenceGrid.vue'
import { mdiChevronDown } from '@mdi/js'

const appState = inject(AppStateKey, null)

interface AcmgDraft {
  classification: AcmgClassification | null
  evidenceJson: string
}

const props = defineProps<{
  /** Current acmg_evidence JSON string from database */
  evidenceJson: string | null
  /** The class stored with that evidence */
  storedClassification: AcmgClassification | null
  /** Variant annotation data for auto-suggestions */
  variantData: VariantAnnotationData | null
  /** Names the variant where the panel itself is out of sight */
  variantLabel?: string
  /** Stable identifier for variant identity across annotation/refresh updates */
  variantKey?: string | null
  /** Persists an applied draft; the draft stays pending unless it resolves true. */
  save?: (draft: AcmgDraft) => Promise<boolean>
}>()

const emit = defineEmits<{
  /** Emitted when evidence changes. Payload: { classification, evidenceJson } */
  change: [payload: AcmgDraft]
}>()

const {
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
  loadSaved,
  loadDraft,
  markSaved,
  serialize,
  isCodeActive,
  isCodeSuggested
} = useAcmgEvidence()

/** All confirmed active codes (pathogenic + benign) for the strength adjustment row */
const activeCodes = computed((): AcmgEvidenceCode[] => [
  ...pathogenicCodes.value.filter((c) => c.confirmed),
  ...benignCodes.value.filter((c) => c.confirmed)
])

/** All evidence codes (for passing to grid sub-component for strength lookups) */
const allEvidenceCodes = computed((): AcmgEvidenceCode[] => [
  ...pathogenicCodes.value,
  ...benignCodes.value
])

interface CodeGroup {
  label: string
  points: number
  codes: AcmgCode[]
}

/** Group pathogenic codes by strength category */
const pathogenicGroups = computed((): CodeGroup[] => [
  {
    label: 'Very Strong',
    points: 8,
    codes: PATHOGENIC_CODES.filter((c) => c.startsWith('PVS')) as unknown as AcmgCode[]
  },
  {
    label: 'Strong',
    points: 4,
    codes: PATHOGENIC_CODES.filter((c) => c.startsWith('PS')) as unknown as AcmgCode[]
  },
  {
    label: 'Moderate',
    points: 2,
    codes: PATHOGENIC_CODES.filter((c) => c.startsWith('PM')) as unknown as AcmgCode[]
  },
  {
    label: 'Supporting',
    points: 1,
    codes: PATHOGENIC_CODES.filter((c) => c.startsWith('PP')) as unknown as AcmgCode[]
  }
])

/** Group benign codes by strength category */
const benignGroups = computed((): CodeGroup[] => [
  {
    label: 'Stand-Alone',
    points: 8,
    codes: BENIGN_CODES.filter((c) => c.startsWith('BA')) as unknown as AcmgCode[]
  },
  {
    label: 'Strong',
    points: 4,
    codes: BENIGN_CODES.filter((c) => c.startsWith('BS')) as unknown as AcmgCode[]
  },
  {
    label: 'Supporting',
    points: 1,
    codes: BENIGN_CODES.filter((c) => c.startsWith('BP')) as unknown as AcmgCode[]
  }
])

function getStrengthPoints(strength: EvidenceStrength): number {
  return EVIDENCE_POINTS[strength]
}

function handleCodeClick(code: AcmgCode): void {
  if (isCodeSuggested(code)) {
    confirmSuggestion(code)
  } else {
    toggleCode(code)
  }
  emitChange()
}

function handleStrengthChange(code: AcmgCode, strength: EvidenceStrength): void {
  setCodeStrength(code, strength)
  emitChange()
}

function handleAutoSuggest(): void {
  if (props.variantData) {
    applySuggestions(props.variantData)
    emitChange()
  }
}

function handleOverride(classification: AcmgClassification | null): void {
  if (classification === overrideClassification.value) {
    setOverride(null)
  } else {
    setOverride(classification)
  }
  emitChange()
}

function handleUseDerived(): void {
  useDerived.value = true
  emitChange()
}

/**
 * Confirm step: criterion clicks, strength changes, overrides and notes build
 * a draft; nothing is written (and no classification changes in the table)
 * until "Apply classification". Applying is then undoable via the snackbar.
 */
const pending = ref<AcmgDraft | null>(null)

/** Serialized saved state; a draft equal to it is not pending. */
let baselineJson = ''

const pendingSummary = computed(() =>
  summarizeAcmgDraft({
    classification: effectiveClassification.value,
    netPoints: classificationResult.value.netPoints,
    codes: activeCodes.value.map((c) => c.code)
  })
)

const classChange = computed(() =>
  describeClassChange(props.storedClassification, effectiveClassification.value)
)

const isSaving = ref(false)
const drafted = () => (pending.value === null ? undefined : effectiveClassification.value)
const { conflict, noteStored } = useAcmgDraftConflict(props, drafted, isSaving)

function emitChange(): void {
  if (pending.value === null) noteStored()
  const evidenceJson = serialize()
  pending.value =
    evidenceFingerprint(evidenceJson) === baselineJson
      ? null
      : { classification: effectiveClassification.value, evidenceJson }
}

let variantEpoch = 0

/** Also true once a save that was not answered in time turned out to be stored. */
const isStored = (draft: AcmgDraft): boolean =>
  draft.classification === props.storedClassification &&
  evidenceFingerprint(draft.evidenceJson) === evidenceFingerprint(props.evidenceJson)

async function applyPending(): Promise<void> {
  emitChange()
  const draft = pending.value
  if (draft === null || isSaving.value) return
  if (overrideReasonMissing.value) {
    appState?.showSnack(OVERRIDE_REASON_REQUIRED, 'error')
    return
  }
  const draftDecision = decision.value
  const takesDerived = useDerived.value
  if (props.save) {
    const epochAtStart = variantEpoch
    isSaving.value = true
    const saved = await props.save(draft).finally(() => (isSaving.value = false))
    await nextTick()
    // Another variant was opened while saving (including A -> B -> A): its state is already loaded.
    if (variantEpoch !== epochAtStart) return
    if (!saved && !isStored(draft)) {
      // The failed write's rollback reloaded the saved evidence: put the draft back.
      if (pending.value === null) loadDraft(draft.evidenceJson, takesDerived)
      pending.value ??= draft
      return // the save has told the user why
    }
  } else {
    emit('change', draft)
  }
  markSaved(draft.classification, draftDecision)
  baselineJson = evidenceFingerprint(draft.evidenceJson)
  pending.value = null
  emitChange() // what was chosen or typed while saving is a new draft
}

function discardPending(): void {
  pending.value = null
  loadSaved(props.evidenceJson, props.storedClassification)
  baselineJson = evidenceFingerprint(serialize())
}

const rootRef = ref<HTMLElement | null>(null)
useUnsavedText(rootRef, () =>
  pending.value === null
    ? null
    : draftAsText(props.variantLabel, pendingSummary.value, pending.value.evidenceJson)
)

const leavePrompt = ref(false)
let resolveLeave: ((leave: boolean) => void) | null = null

/** Null when nothing is unsaved; otherwise asks, and resolves true once it is safe to leave. */
function confirmLeave(): Promise<boolean> | null {
  emitChange() // notes typed but not blurred yet
  if (pending.value === null) return null
  // Unconfirmed suggestions alone are not work to lose.
  if (
    !hasMeaningfulAcmgEvidence(pending.value.evidenceJson) &&
    !hasMeaningfulAcmgEvidence(props.evidenceJson)
  )
    return null
  leavePrompt.value = true
  return new Promise((resolve) => (resolveLeave = resolve))
}

/** The draft is gone (state reloaded, panel removed): nothing left to ask about. */
function settleLeave(leave: boolean): void {
  leavePrompt.value = false
  resolveLeave?.(leave)
  resolveLeave = null
}

async function answerLeave(answer: 'apply' | 'discard' | 'cancel'): Promise<void> {
  const resolve = resolveLeave
  if (resolve === null) return // already answered (double click)
  // Taken before the save: its evidence reload must not settle the prompt early.
  resolveLeave = null
  leavePrompt.value = false
  try {
    if (answer === 'apply') await applyPending()
    else if (answer === 'discard') discardPending()
  } catch {
    appState?.showSnack('Failed to save ACMG classification', 'error')
  } finally {
    // Also after a rejected save: the held selection change must not wait forever.
    resolve(pending.value === null)
  }
}

function onLeaveKeydown(e: KeyboardEvent): void {
  if (e.key !== 'Escape') return
  // Escape answers the prompt only; the panel and the tables also listen for it on window.
  e.stopPropagation()
  void answerLeave('cancel')
}

// Load state when evidence JSON, stored class or variant identity changes.
// Watching variantData ensures we reset when switching between variants
// that both have null evidence (where evidenceJson alone wouldn't trigger).
watch(
  () =>
    [props.evidenceJson, props.variantData, props.variantKey, props.storedClassification] as const,
  (_, old) => {
    // Same variant (late annotation load, a save's own reload): the draft and its prompt stay.
    const isSameVariant =
      old !== undefined &&
      (props.variantKey !== undefined && old[2] !== undefined
        ? props.variantKey === old[2]
        : old[1] === props.variantData)
    if (!isSameVariant) {
      variantEpoch++
    }
    if (isSameVariant) {
      emitChange()
      if (props.evidenceJson === old[0] && props.storedClassification === old[3]) return
    }
    // While it is being saved, the draft is only shown as if it were stored.
    const isDraft = pending.value !== null && (isSaving.value || !isStored(pending.value))
    const draft = isSameVariant && isDraft ? pending.value : null
    const takesDerived = useDerived.value
    loadSaved(props.evidenceJson, props.storedClassification)
    baselineJson = evidenceFingerprint(serialize())
    if (draft !== null) return loadDraft(draft.evidenceJson, takesDerived)
    pending.value = null
    settleLeave(true)
  },
  { immediate: true }
)

onBeforeUnmount(() => settleLeave(true))

defineExpose({
  applyPending,
  discardPending,
  pending,
  confirmLeave,
  applySuggestions: handleAutoSuggest
})
</script>

<style scoped>
.acmg-classification-panel {
  font-size: 0.8125rem;
}

.acmg-apply-bar {
  border: 1px solid rgb(var(--v-theme-primary));
  border-radius: 4px;
  background: color-mix(in srgb, rgb(var(--v-theme-primary)) 8%, rgb(var(--v-theme-surface)));
}
</style>
