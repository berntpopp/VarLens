<template>
  <!-- order=1: laid out after the app footer, so the footer spans beneath the
       panel and docking never moves the footer controls (layout shift). -->
  <v-navigation-drawer
    :model-value="open"
    tag="aside"
    aria-label="Variant details"
    location="right"
    :order="1"
    :temporary="!detailPanelDocked"
    :persistent="true"
    :scrim="false"
    :width="effectiveWidth"
    @update:model-value="emit('update:open', $event)"
  >
    <div class="resize-handle" @mousedown="startResize" />

    <v-card flat class="h-100 d-flex flex-column">
      <v-toolbar color="transparent" density="compact" flat>
        <v-toolbar-title class="text-body-large">
          <h2 ref="headingRef" tabindex="-1" class="panel-heading text-truncate">{{ heading }}</h2>
        </v-toolbar-title>
        <IconButton
          label="Close variant details"
          :icon="mdiClose"
          @click="emit('update:open', false)"
        />
      </v-toolbar>

      <v-divider />

      <div
        ref="scrollRef"
        data-testid="variant-details-scroll"
        class="flex-grow-1 overflow-y-auto pa-3"
      >
        <v-skeleton-loader
          v-if="variant && isLoading"
          type="card-heading, list-item-three-line@4"
          class="variant-details-skeleton"
        />

        <template v-else-if="variant">
          <VariantIdentitySection
            :variant="variant"
            :colocated-variants="colocatedVariants"
            :genome-build="genomeBuild"
            class="mb-2"
            @open-protein-view="openProteinView"
          />
          <ProteinPreviewStrip :variant="variant" class="mb-4" @open="openProteinView" />

          <!-- SV/CNV/STR details; a cohort row has no per-call fields, so it shows the call context only -->
          <ExtensionDetailsSection
            :variant="variant as unknown as Record<string, unknown>"
            :genome-build="genomeBuild"
            :summary-only="mode === 'cohort'"
          />

          <TranscriptSection
            :variant-id="caseVariantId"
            :vep-transcripts="allTranscripts"
            :vep-loading="vepLoading"
            :vep-error="vepError"
            :mode="mode"
            :variant-chr="variant.chr"
            :variant-pos="variant.pos"
            :variant-transcript="variant.transcript"
            :variant-ref="variant.ref"
            :variant-alt="variant.alt"
            :fetch-vep="vepUnavailableReason === null ? fetchVepForBuild : undefined"
            :fetch-vep-unavailable-reason="vepUnavailableReason"
            class="mb-4"
            @transcript-switched="emit('variant-updated')"
          />

          <v-divider class="mb-4" />

          <AnnotationScoresSection
            :variant="variant"
            :preferred-transcript="preferredTranscript"
            :vep-loading="vepLoading"
            :is-offline="isOffline"
            :revel-score="revelScore"
            :alphamissense-score="alphamissenseScore"
            :spliceai-max-delta="spliceaiMaxDelta"
            :is-loading="isLoading"
            class="mb-4"
          />

          <InfoFieldsSection
            v-if="mode === 'case'"
            :info-json="(variant as Variant).info_json"
            :case-id="caseId"
          />

          <!-- VEP metadata (consequence + cache indicator) -->
          <div v-if="mostSevereConsequence" class="text-body-small mb-2">
            <v-chip size="x-small" :color="consequenceChipColor(mostSevereConsequence)" label>
              {{ formatConsequence(mostSevereConsequence) }}
            </v-chip>
          </div>

          <div v-if="isCached && cachedAt" class="text-body-small text-muted mb-2">
            Cached from {{ cachedAt.toLocaleDateString() }}
          </div>

          <v-divider class="mb-4" />

          <!-- Section 3: ACMG Classification -->
          <div class="acmg-section mb-4">
            <div class="d-flex align-center flex-wrap ga-1 mb-2">
              <h3 class="text-title-small">ACMG Classification</h3>
              <ClinGenSpecChips :gene="variant.gene_symbol ?? null" />
            </div>

            <div class="d-flex flex-wrap ga-1 mb-2">
              <v-chip
                v-for="cls in ACMG_CLASSIFICATIONS"
                :key="cls"
                role="button"
                :aria-pressed="currentQuickClassification === cls"
                :aria-label="`${ACMG_ABBREV[cls]} (${cls})`"
                :color="currentQuickClassification === cls ? ACMG_COLORS[cls] : undefined"
                :variant="currentQuickClassification === cls ? 'flat' : 'outlined'"
                size="small"
                label
                class="cursor-pointer"
                :disabled="!canWrite || acmgLocked"
                @click="handleQuickClassify(cls)"
              >
                {{ ACMG_ABBREV[cls] }}
              </v-chip>
              <v-chip
                v-if="currentQuickClassification && canWrite && !acmgLocked"
                variant="text"
                size="small"
                class="cursor-pointer text-medium-emphasis"
                aria-label="Clear classification"
                @click="handleQuickClassify(null)"
              >
                <v-icon size="x-small" :icon="mdiClose" />
              </v-chip>
            </div>
            <div v-if="acmgLocked && canWrite" class="text-caption text-medium-emphasis mb-1">
              {{ ACMG_EVIDENCE_LOCK_HINT }}
            </div>

            <!-- Evidence-based classification panel -->
            <div v-if="canWrite" class="mb-1">
              <div
                v-if="suggestedAcmgCodes.length > 0"
                class="d-flex align-center justify-end mb-1"
              >
                <v-btn
                  size="x-small"
                  variant="text"
                  color="primary"
                  density="compact"
                  class="text-caption px-1"
                  data-testid="apply-acmg-suggestions-btn"
                  @click="handleApplySuggestionsPreview"
                >
                  Apply suggestions ({{ suggestedAcmgCodes.join(', ') }})
                </v-btn>
              </div>
              <v-expansion-panels v-model="acmgExpanded" variant="accordion">
                <v-expansion-panel :value="0">
                  <v-expansion-panel-title class="text-body-2 pa-2">
                    <v-icon size="small" class="mr-1" :icon="mdiClipboardCheckOutline" />
                    Evidence editor
                    <span v-if="hasAcmgEvidence" class="text-caption text-medium-emphasis ml-1">
                      (has evidence)
                    </span>
                    <!-- Inline suggestion preview pills (read-only chips) (#685, #669) -->
                    <div
                      v-if="suggestedAcmgCodes.length > 0"
                      class="d-inline-flex align-center ga-1 ml-2"
                      data-testid="acmg-suggested-preview"
                    >
                      <v-chip
                        v-for="code in suggestedAcmgCodes"
                        :key="code"
                        size="x-small"
                        color="warning"
                        variant="tonal"
                        class="text-caption font-weight-bold"
                      >
                        {{ code }}
                      </v-chip>
                    </div>
                  </v-expansion-panel-title>
                  <v-expansion-panel-text>
                    <StoredAnnotationNotice
                      v-if="scopedAnnotation.state.value !== 'ready'"
                      :state="scopedAnnotation.state.value"
                      @retry="scopedAnnotation.retry"
                    />
                    <AcmgClassificationPanel
                      v-else
                      ref="acmgPanelRef"
                      :variant-key="variantKey"
                      :variant-label="`${variant.chr}:${variant.pos} ${variant.ref}>${variant.alt} (${heading})`"
                      :evidence-json="currentAcmgEvidence"
                      :stored-classification="currentQuickClassification"
                      :variant-data="currentVariantData"
                      :save="handleAcmgEvidenceChange"
                    />
                  </v-expansion-panel-text>
                </v-expansion-panel>
              </v-expansion-panels>
            </div>

            <div v-if="hasGlobalAcmg && mode === 'case'" class="text-body-small text-muted mt-1">
              Global: {{ globalAcmgClassification }}
            </div>
          </div>

          <v-divider class="mb-4" />

          <!-- Section 4: Tags (case mode only) -->
          <template v-if="mode === 'case' && caseId !== null && 'id' in variant">
            <TagsSection
              :case-id="caseId"
              :variant-id="(variant as Variant).id"
              class="mb-4"
              @changed="handleTagsChanged"
            />
            <v-divider class="mb-4" />
          </template>

          <!-- Section 5: Comments -->
          <CommentsSection :variant="variant" :case-id="caseId" :mode="mode" class="mb-4" />

          <v-divider class="mb-4" />

          <!-- Section 6: Activity Log -->
          <v-expansion-panels variant="accordion" class="mb-4">
            <v-expansion-panel>
              <v-expansion-panel-title class="text-body-2">
                <v-icon size="small" class="mr-1" :icon="mdiHistory" />
                Activity Log
              </v-expansion-panel-title>
              <v-expansion-panel-text>
                <ActivityLogPanel :entity-keys="auditEntityKeys" />
              </v-expansion-panel-text>
            </v-expansion-panel>
          </v-expansion-panels>

          <v-divider class="mb-4" />

          <!-- Section 7: External Links -->
          <ExternalLinksSection :variant="variant" :genome-build="genomeBuild" />
        </template>

        <div v-else class="text-muted text-center mt-4">Select a variant to view details</div>
      </div>
    </v-card>
  </v-navigation-drawer>
</template>

<script setup lang="ts">
import {
  ref,
  onMounted,
  onUnmounted,
  computed,
  watch,
  defineAsyncComponent,
  inject,
  provide,
  type AsyncComponentLoader
} from 'vue'
import { useVariantAcmgPreview } from '../composables/useVariantAcmgPreview'
import { AppStateKey } from '../composables/useAppState'
import { usePanelResize } from '../composables/usePanelResize'
import { useResponsiveLayout } from '../composables/useResponsiveLayout'
import { clampDetailPanelWidth } from '../utils/responsive-layout'
import { formatConsequence, variantHeading } from '../utils/formatters'
import { globalAnnotationEntityKey } from '../../../shared/audit/annotation-entity-key'
import { followTranscripts } from '../queries/transcript-use'
import { useAcmgUndo } from '../composables/useAcmgUndo'
import { useStoredAnnotation } from '../composables/useStoredAnnotation'
import { hasDecidingAcmgEvidence, hasMeaningfulAcmgEvidence } from '../utils/acmg/acmg-undo'
import { useVepEnrichment } from '../composables/useVepEnrichment'
import VariantIdentitySection from './VariantIdentitySection.vue'
import { consequenceChipColor } from '../config/displayConfig'
import ClinGenSpecChips from './ClinGenSpecChips.vue'
import StoredAnnotationNotice from './StoredAnnotationNotice.vue'
import ProteinPreviewStrip from './protein/ProteinPreviewStrip.vue'
import type { ProteinViewTab } from '../config/proteinViewConfig'
import IconButton from './common/IconButton.vue'
import { usePanelFocus } from '../composables/usePanelFocus'
import { isOverlayOpen, isTextEntryFocused } from '../composables/useTableKeyboardNav'
import AnnotationScoresSection from './AnnotationScoresSection.vue'
import TranscriptSection from './TranscriptSection.vue'
import ExtensionDetailsSection from './variant-details/ExtensionDetailsSection.vue'
import InfoFieldsSection from './variant-details/InfoFieldsSection.vue'

// Lazy-load non-critical panel sections to speed up initial open
import SectionSkeleton from './SectionSkeleton.vue'

const lazySection = (loader: AsyncComponentLoader) =>
  defineAsyncComponent({ loader, delay: 0, loadingComponent: SectionSkeleton })
const ExternalLinksSection = lazySection(() => import('./ExternalLinksSection.vue'))
const CommentsSection = lazySection(() => import('./CommentsSection.vue'))
const TagsSection = lazySection(() => import('./TagsSection.vue'))
const AcmgClassificationPanel = lazySection(() => import('./AcmgClassificationPanel.vue'))
const ActivityLogPanel = lazySection(() => import('./ActivityLogPanel.vue'))
import type { Variant } from '../../../shared/types/api'
import type { CohortVariant } from '../../../shared/types/cohort'
import {
  ACMG_EVIDENCE_LOCK_HINT,
  type AcmgClassification
} from '../../../shared/config/domain.config'
import {
  ACMG_COLORS,
  ACMG_ABBREV,
  ACMG_CLASSIFICATIONS,
  AnnotationBuildKey
} from '../composables/useAnnotations'
import {
  caseRow,
  globalRow,
  shownAnnotation,
  type CaseRowRef,
  type GlobalRowRef
} from '../composables/annotation-cache'
import { mdiClipboardCheckOutline, mdiClose, mdiHistory } from '@mdi/js'
import { isWebRuntime } from '../utils/runtime-mode'
import { useCapabilityStore } from '../stores/capabilityStore'
import { usePermissions } from '../composables/usePermissions'
import { useVariantGenomeBuild } from '../composables/useVariantGenomeBuild'

const { canWrite } = usePermissions()

interface Props {
  open: boolean
  variant: Variant | CohortVariant | null
  caseId: number | null
  mode: 'case' | 'cohort'
}

const props = defineProps<Props>()

const emit = defineEmits<{
  'update:open': [value: boolean]
  'variant-updated': []
}>()

// Move focus into the panel on open; restore it to the originating row on close
const headingRef = ref<HTMLElement | null>(null)
usePanelFocus(() => props.open, headingRef)
const heading = computed(() => variantHeading(props.variant))
const scrollRef = ref<HTMLElement | null>(null)
// Keyed on the locus (case and cohort rows alike), so a refresh does not jump
const locus = computed(() =>
  props.variant
    ? [props.variant.chr, props.variant.pos, props.variant.ref, props.variant.alt].join(':')
    : null
)
watch(locus, () => scrollRef.value?.scrollTo({ top: 0 }))
/** `variants.id` in the open case. */
const caseVariantId = computed(() =>
  props.mode === 'case' && props.variant !== null && 'id' in props.variant ? props.variant.id : null
)
const genomeBuild = useVariantGenomeBuild(props)

const appState = inject(AppStateKey, null)

// External lookups: always on in desktop; an admin-controlled, default-off
// server setting in web; read from the capability document (fail-closed).
const capabilities = useCapabilityStore()
// Never guess the build: the same position is another base in GRCh37 and GRCh38.
const vepUnavailableReason = computed<string | null>(
  () =>
    capabilities.capabilityReason('vepEnrichment') ??
    (genomeBuild.value === null ? 'The genome build of this variant is not known.' : null)
)

// The protein view is the shell's (ProteinViewHost), shared with the row menu and `p`.
function openProteinView(tab: ProteinViewTab): void {
  if (props.variant !== null) appState?.openProteinView(props.variant, tab)
}

function handleTagsChanged(): void {
  if (isWebRuntime()) emit('variant-updated')
}

const { panelWidth, startResize } = usePanelResize()

// Docked beside the table at >= 1440 px (v-main shrinks, nothing is covered);
// an overlay below that, capped at min(800px, 45vw); full width when narrow.
const { detailPanelFullWidth, detailPanelDocked, width: displayWidth } = useResponsiveLayout()
const effectiveWidth = computed(() =>
  detailPanelFullWidth.value
    ? displayWidth.value
    : clampDetailPanelWidth(panelWidth.value, displayWidth.value)
)

// The panel sits outside the views: its comments section reads this variant's build.
provide(AnnotationBuildKey, genomeBuild)
// ACMG writes go through the undo-snackbar wrappers (same signatures)
const {
  setAcmgClassification,
  setAcmgClassificationWithEvidence,
  setGlobalAcmgClassification,
  setGlobalAcmgClassificationWithEvidence
} = useAcmgUndo({ genomeBuild })

// Use VEP enrichment composable (fetches VEP, myvariant.info, and SpliceAI in parallel)
const {
  vepLoading,
  vepError,
  isOffline,
  isCached,
  cachedAt,
  preferredTranscript,
  allTranscripts,
  colocatedVariants,
  mostSevereConsequence,
  revelScore,
  alphamissenseScore,
  spliceaiMaxDelta,
  isLoading,
  fetchVep,
  clearData: clearVepData
} = useVepEnrichment({ geneSymbol: () => props.variant?.gene_symbol ?? null })

const fetchVepForBuild = (chr: string, pos: number, ref: string, alt: string): Promise<void> =>
  fetchVep(chr, pos, ref, alt, genomeBuild.value ?? undefined)

// The stored annotations: loaded when the variant changes, and the editor waits for its row.
const globalTarget = (): GlobalRowRef | null =>
  props.variant === null ? null : globalRow(genomeBuild.value, props.variant)
const caseTarget = (): CaseRowRef | null => {
  const { variant, caseId, mode } = props
  return variant === null || mode !== 'case' || caseId === null || !('id' in variant)
    ? null
    : caseRow(caseId, variant.id, variant)
}
const globalAnnotation = useStoredAnnotation(globalTarget)
const caseAnnotation = useStoredAnnotation(caseTarget)
/** The row this panel classifies. */
const scopedAnnotation = computed(() => (props.mode === 'case' ? caseAnnotation : globalAnnotation))

/** Shown in case mode, next to the case's own class. */
const globalAcmgClassification = computed(
  () => globalAnnotation.stored.value?.acmg_classification ?? null
)

// A global history is keyed by build (#577); entries from before applied to every build.
const auditEntityKeys = computed<string[]>(() => {
  if (!props.variant) return []
  if (props.mode === 'case' && props.caseId !== null && 'id' in props.variant) {
    return [`case:${props.caseId}:variant:${(props.variant as Variant).id}`]
  }
  const legacy = globalAnnotationEntityKey(props.variant)
  return genomeBuild.value === null
    ? [legacy]
    : [globalAnnotationEntityKey(props.variant, genomeBuild.value), legacy]
})

const hasGlobalAcmg = computed(() => globalAcmgClassification.value !== null)

const currentAcmgEvidence = computed(
  () => scopedAnnotation.value.stored.value?.acmg_evidence ?? null
)
const hasAcmgEvidence = computed(() => hasMeaningfulAcmgEvidence(currentAcmgEvidence.value))
const acmgLocked = computed(() => hasDecidingAcmgEvidence(currentAcmgEvidence.value))

const {
  currentVariantData,
  variantKey,
  suggestedAcmgCodes,
  acmgExpanded,
  acmgPanelRef,
  handleApplySuggestionsPreview
} = useVariantAcmgPreview({
  variant: computed(() => props.variant),
  caseId: computed(() => props.caseId),
  revelFallback: revelScore,
  spliceAiFallback: spliceaiMaxDelta
})

const currentQuickClassification = computed(
  () => scopedAnnotation.value.stored.value?.acmg_classification ?? null
)

/** A second click on the class takes it off, if the user can have read that it is set. */
const classAsRead = (): AcmgClassification | null => {
  const row = props.mode === 'case' ? caseTarget() : globalTarget()
  const shown = row === null ? undefined : shownAnnotation(row)[0]
  return shown === undefined
    ? currentQuickClassification.value
    : (shown?.acmg_classification ?? null)
}

const handleQuickClassify = async (classification: AcmgClassification | null): Promise<void> => {
  if (props.variant === null || acmgLocked.value) return
  const val = classification === classAsRead() ? null : classification
  const { chr, pos, ref: r, alt: a } = props.variant
  if (props.mode === 'case' && props.caseId !== null) {
    await setAcmgClassification(props.caseId, (props.variant as Variant).id, chr, pos, r, a, val)
  } else {
    await setGlobalAcmgClassification(chr, pos, r, a, val)
  }
}

const handleAcmgEvidenceChange = async (payload: {
  classification: AcmgClassification | null
  evidenceJson: string
}): Promise<boolean> => {
  if (props.variant === null) return false
  const { chr, pos, ref: r, alt: a } = props.variant
  return props.mode === 'case' && props.caseId !== null
    ? setAcmgClassificationWithEvidence(
        props.caseId,
        (props.variant as Variant).id,
        chr,
        pos,
        r,
        a,
        payload.classification,
        payload.evidenceJson
      )
    : setGlobalAcmgClassificationWithEvidence(
        chr,
        pos,
        r,
        a,
        payload.classification,
        payload.evidenceJson
      )
}

watch([caseVariantId, locus], () => props.variant !== null && clearVepData(), {
  immediate: true
})
followTranscripts({
  isShown: (variantId) => variantId === caseVariantId.value,
  show: (_variantId, fields) => {
    const { transcript } = props.variant as Variant
    if (transcript !== fields.transcript) appState?.updatePanelVariant(fields)
  }
})

appState?.setPanelLeaveGuard(() => acmgPanelRef.value?.confirmLeave() ?? null)

// Escape closes the panel, unless a text field or an open menu/dialog owns it
const handleKeydown = (e: KeyboardEvent): void => {
  if (e.key !== 'Escape' || !props.open || isTextEntryFocused() || isOverlayOpen()) return
  e.preventDefault()
  emit('update:open', false)
}
onMounted(() => window.addEventListener('keydown', handleKeydown))
onUnmounted(() => {
  window.removeEventListener('keydown', handleKeydown)
  appState?.setPanelLeaveGuard(null)
})
</script>

<style scoped>
.panel-heading {
  font: inherit;
  margin: 0;
}

.panel-heading:focus {
  outline: none;
}

.panel-heading:focus-visible {
  outline: 2px solid rgb(var(--v-theme-primary));
}

.resize-handle {
  position: absolute;
  left: 0;
  top: 0;
  bottom: 0;
  width: 6px;
  cursor: ew-resize;
  background: transparent;
  z-index: 10;
}

.resize-handle:hover {
  background: color-mix(in srgb, rgb(var(--v-theme-primary)) 20%, transparent);
}

.cursor-pointer {
  cursor: pointer;
}
</style>
