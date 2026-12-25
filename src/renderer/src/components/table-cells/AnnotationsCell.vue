<template>
  <div class="d-flex align-center ga-1">
    <!-- Star toggle -->
    <button
      type="button"
      class="annotation-btn"
      :class="{ 'has-global': showGlobalIndicators && displayGlobalStarred }"
      :aria-label="labels.star"
      :aria-pressed="displayStarred"
      :data-tooltip="withShortcut(labels.star, 'star')"
      data-tooltip-location="top"
      :disabled="readOnly"
      @click.stop="emit('star-toggle')"
    >
      <CellIcon
        :icon="displayStarred ? mdiStar : mdiStarOutline"
        :color="displayStarred ? 'star' : 'muted'"
        size="x-small"
      />
    </button>

    <!-- ACMG classification: opens the table's shared quick-classify menu -->
    <button
      ref="acmgButtonRef"
      type="button"
      class="annotation-btn"
      :class="{ 'has-global': showGlobalIndicators && displayGlobalAcmg }"
      :aria-label="labels.acmg"
      aria-haspopup="menu"
      :aria-expanded="menu.isOpenFor(acmgButtonRef)"
      :data-tooltip="withShortcut(labels.acmg, 'acmg')"
      data-tooltip-location="top"
      :disabled="readOnly && variant === undefined"
      @click.stop="openAcmgMenu"
    >
      <CellChip v-if="displayAcmg" :color="ACMG_COLORS[displayAcmg]" size="x-small" label>
        {{ ACMG_ABBREV[displayAcmg] }}
      </CellChip>
      <CellIcon v-else :icon="mdiClipboardCheckOutline" size="x-small" color="muted" />
    </button>
    <!-- Standalone use (no table provided a shared menu): own menu instance -->
    <AcmgQuickMenu v-if="localMenu" :state="localMenu" />

    <!-- Comment -->
    <button
      type="button"
      class="annotation-btn"
      :class="{ 'has-global': showGlobalIndicators && displayHasGlobalComment }"
      :aria-label="labels.comment"
      :data-tooltip="withShortcut(labels.comment, 'comment')"
      data-tooltip-location="top"
      @click.stop="emit('comment-click')"
    >
      <CellIcon
        :icon="commentFilled ? mdiCommentText : mdiCommentTextOutline"
        :color="commentFilled ? 'primary' : 'muted'"
        size="x-small"
      />
    </button>

    <!-- Tags (#125): coloured dots in a fixed 2x2 box; opens the table's tag menu -->
    <button
      v-if="tagMenu && tagSource"
      ref="tagButtonRef"
      type="button"
      class="annotation-btn tag-btn"
      :aria-label="tagLabel"
      aria-haspopup="menu"
      :aria-expanded="tagMenu.isOpenFor(tagButtonRef)"
      :data-tooltip="tagLabel"
      data-tooltip-location="top"
      @click.stop="openTagMenu"
    >
      <span v-if="rowTags.length > 0" class="tag-dots" aria-hidden="true">
        <span
          v-for="tag in tagDots"
          :key="tag.id"
          class="tag-dot"
          :style="{ backgroundColor: tag.color }"
        />
        <span v-if="rowTags.length > MAX_TAG_DOTS" class="tag-dots-more">+</span>
      </span>
      <CellIcon v-else :icon="mdiTagOutline" size="x-small" color="muted" />
    </button>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import type { AcmgClassification } from '../../../../shared/config/domain.config'
import type { AnnotationScope } from '../../../../shared/types/annotations'
import type { Variant } from '../../../../shared/types/api'
import type { CohortVariant } from '../../../../shared/types/cohort'
import { ACMG_COLORS, ACMG_ABBREV } from '../../composables/useAnnotations'
import {
  caseRow,
  globalRow,
  shownAnnotation,
  type ShownAnnotation
} from '../../composables/annotation-cache'
import { buildGetter } from '../../composables/annotation-scope'
import { CellChip, CellIcon } from './cell-components'
import AcmgQuickMenu from './AcmgQuickMenu.vue'
import { withShortcut } from '../../config/keyboardShortcuts'
import { createAcmgQuickMenuState, injectAcmgQuickMenu, type AcmgPick } from './acmg-quick-menu'
import {
  mdiClipboardCheckOutline,
  mdiCommentText,
  mdiCommentTextOutline,
  mdiStar,
  mdiStarOutline,
  mdiTagOutline
} from '@mdi/js'
import { logService } from '../../services/LogService'
import { formatError } from '../../utils/ipc-result'
import { injectTagQuickMenu, tagButtonLabel, toggleCaseRowTag } from './tag-quick-menu'
import {
  acmgLabel,
  acmgReadOnlyLabel,
  commentLabel,
  starLabel,
  type AnnotationDisplayState
} from './annotations-cell-labels'

interface Props {
  /** Current starred state (per-case for Case Analysis, global for Cohort) */
  isStarred: boolean
  /** Global starred state (Case Analysis only) */
  isGlobalStarred?: boolean
  /** Current ACMG classification (per-case for Case Analysis, global for Cohort) */
  acmgClassification: AcmgClassification | null
  /** Global ACMG classification (Case Analysis only) */
  globalAcmgClassification?: AcmgClassification | null
  /** Has comment (per-case for Case Analysis, global for Cohort) */
  hasComment: boolean
  /** Has global comment (Case Analysis only) */
  hasGlobalComment?: boolean
  /** Show global indicator rings (true for Case Analysis, false for Cohort) */
  showGlobalIndicators?: boolean
  /** Annotation scope: controls display priority and action routing */
  annotationScope?: AnnotationScope
  /** Viewer role: star and ACMG are display-only (comment still opens read-only). */
  readOnly?: boolean
  /** Stored ACMG evidence decides the class: the quick classes are disabled. */
  acmgLocked?: boolean
  /** The row's variant, for the quick menu's Protein view entry */
  variant?: Variant | CohortVariant
  /** Tag dots: the case row's own tags, or (read-only) those of the cohort row's carriers */
  tagSource?: 'case' | 'carriers'
}

interface Emits {
  (e: 'star-toggle'): void
  (e: 'acmg-select', ...pick: AcmgPick): void
  (e: 'acmg-evidence-click'): void
  (e: 'comment-click'): void
}

const props = withDefaults(defineProps<Props>(), {
  isGlobalStarred: false,
  globalAcmgClassification: null,
  hasGlobalComment: false,
  showGlobalIndicators: true,
  annotationScope: 'case',
  variant: undefined,
  tagSource: undefined
})

const emit = defineEmits<Emits>()

// Display swap: in "all" mode, global becomes primary, per-case becomes ring indicator
const displayStarred = computed(() =>
  props.annotationScope === 'all' ? props.isGlobalStarred : props.isStarred
)
const displayGlobalStarred = computed(() =>
  props.annotationScope === 'all' ? props.isStarred : props.isGlobalStarred
)
const displayAcmg = computed(() =>
  props.annotationScope === 'all' ? props.globalAcmgClassification : props.acmgClassification
)
const displayGlobalAcmg = computed(() =>
  props.annotationScope === 'all' ? props.acmgClassification : props.globalAcmgClassification
)
const displayHasComment = computed(() =>
  props.annotationScope === 'all' ? props.hasGlobalComment : props.hasComment
)
const displayHasGlobalComment = computed(() =>
  props.annotationScope === 'all' ? props.hasComment : props.hasGlobalComment
)

// Case Analysis fills the comment icon for either scope; Cohort only for its own
const commentFilled = computed(() =>
  props.showGlobalIndicators
    ? displayHasComment.value || displayHasGlobalComment.value
    : displayHasComment.value
)

// Quick-classify menu: the table's shared instance, or a private one when the
// cell is rendered outside a table (keeps the cell usable on its own).
const sharedMenu = injectAcmgQuickMenu()
const localMenu = sharedMenu ? null : createAcmgQuickMenuState()
const menu = sharedMenu ?? localMenu!
const acmgButtonRef = ref<HTMLButtonElement | null>(null)
const build = buildGetter({})

/** Of the row that a pick changes. */
function shownNow(): ShownAnnotation | undefined {
  const { variant, annotationScope } = props
  if (variant === undefined) return undefined
  const row =
    annotationScope === 'case' && 'case_id' in variant
      ? caseRow(variant.case_id, variant.id, variant)
      : globalRow(build(), variant)
  return row === null ? undefined : shownAnnotation(row)
}

function openAcmgMenu(): void {
  if (!acmgButtonRef.value) return
  const shown = shownNow()
  menu.toggle(acmgButtonRef.value, {
    // Read while the menu is open too: another user may change the class meanwhile. A pick
    // is then refused all the same: it may have been made before the change showed.
    get current() {
      return displayAcmg.value ?? null
    },
    get locked() {
      return props.acmgLocked
    },
    select: (classification) => emit('acmg-select', classification, shown),
    openEvidence: () => emit('acmg-evidence-click'),
    variant: props.variant,
    readOnly: props.readOnly === true
  })
}

// Tags: the table's shared menu; no button when rendered outside a table.
const MAX_TAG_DOTS = 4
const tagMenu = injectTagQuickMenu()
const tagButtonRef = ref<HTMLButtonElement | null>(null)
// Same reference while unchanged, so an unrelated cache update re-renders nothing.
const knownTags = computed(() => {
  const variant = props.variant as Variant | undefined
  if (tagMenu === null || variant === undefined || props.tagSource !== 'case') return undefined
  return tagMenu.knownTags(variant.case_id, variant.id)
})
const rowTags = computed(() => {
  if (tagMenu === null || props.variant === undefined) return []
  const known = knownTags.value
  // Known tags are filtered by the tag list too, which drops a deleted tag.
  return tagMenu.tagsOf(known !== undefined ? known.map((t) => t.id) : props.variant.tag_ids)
})
// More than four tags: three dots and a "+" keep the box the same size.
const tagDots = computed(() =>
  rowTags.value.length > MAX_TAG_DOTS ? rowTags.value.slice(0, MAX_TAG_DOTS - 1) : rowTags.value
)
const tagsReadOnly = computed(() => props.readOnly === true || props.tagSource !== 'case')
const tagLabel = computed(() => tagButtonLabel(rowTags.value, tagsReadOnly.value))

function openTagMenu(): void {
  const variant = props.variant as Variant | undefined
  if (tagMenu === null || tagButtonRef.value === null || variant === undefined) return
  const target = { caseId: variant.case_id, variantId: variant.id }
  tagMenu.toggle(tagButtonRef.value, {
    assigned: () => rowTags.value,
    toggle: tagsReadOnly.value
      ? undefined
      : (tag) =>
          void toggleCaseRowTag(target, rowTags.value, tag).catch((error: unknown) =>
            logService.error(`Failed to toggle tag: ${formatError(error)}`, 'tags')
          ),
    readOnlyHint:
      props.tagSource === 'carriers'
        ? 'Tags given in the carrier cases. Assign tags in the case view.'
        : undefined
  })
}

// One string per action: aria-label and delegated tooltip (no per-cell v-tooltip)
const labels = computed(() => {
  const state: AnnotationDisplayState = {
    scope: props.annotationScope,
    showGlobalIndicators: props.showGlobalIndicators,
    starred: displayStarred.value,
    secondaryStarred: displayGlobalStarred.value,
    acmg: displayAcmg.value,
    secondaryAcmg: displayGlobalAcmg.value,
    hasComment: displayHasComment.value,
    secondaryHasComment: displayHasGlobalComment.value
  }
  // Viewers: the ACMG button opens the row menu read-only (it carries the Protein view).
  const acmg = props.readOnly === true ? acmgReadOnlyLabel(state) : acmgLabel(state)
  return { star: starLabel(state), acmg, comment: commentLabel(state) }
})
</script>
