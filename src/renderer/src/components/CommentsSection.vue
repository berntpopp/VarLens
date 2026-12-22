<template>
  <div class="comments-section">
    <h3 class="text-title-small mb-2">Comments</h3>
    <StoredAnnotationNotice v-if="storedState === 'failed'" state="failed" @retry="retry" />

    <!-- Global comment -->
    <div class="comment-block mb-3">
      <div class="d-flex align-center justify-space-between mb-1">
        <span class="text-body-small font-weight-medium">Global Comment</span>
        <v-btn
          v-if="globalComment && canWrite"
          aria-label="Delete global comment"
          icon
          size="x-small"
          variant="text"
          color="error"
          @click="confirmDeleteGlobal"
        >
          <v-icon size="small" :icon="mdiDelete" />
        </v-btn>
      </div>
      <!-- Keyed by row: an editor kept open by a failed save must not follow to the next one -->
      <InlineEditableText
        :key="rowKey"
        :model-value="globalComment"
        :placeholder="placeholder(COMMENT_PLACEHOLDERS.global)"
        :disabled="storedState !== 'ready'"
        :loading="globalSaving"
        :readonly="!canWrite"
        :save="saveGlobal"
      />
      <div v-if="globalTimestamps" class="text-body-small text-muted mt-1">
        {{ formatTimestamp(globalTimestamps.created_at) }}
        <span v-if="globalTimestamps.updated_at !== globalTimestamps.created_at">
          (edited {{ formatTimestamp(globalTimestamps.updated_at) }})
        </span>
      </div>
    </div>

    <!-- Per-case comment (only in case mode) -->
    <div v-if="mode === 'case' && caseId" class="comment-block">
      <div class="d-flex align-center justify-space-between mb-1">
        <span class="text-body-small font-weight-medium">Case Comment</span>
        <v-btn
          v-if="perCaseComment && canWrite"
          aria-label="Delete case comment"
          icon
          size="x-small"
          variant="text"
          color="error"
          @click="confirmDeletePerCase"
        >
          <v-icon size="small" :icon="mdiDelete" />
        </v-btn>
      </div>
      <!-- Keyed by row: an editor kept open by a failed save must not follow to the next one -->
      <InlineEditableText
        :key="rowKey"
        :model-value="perCaseComment"
        :placeholder="placeholder(COMMENT_PLACEHOLDERS.perCase)"
        :disabled="storedState !== 'ready'"
        :loading="perCaseSaving"
        :readonly="!canWrite"
        :save="savePerCase"
      />
      <div v-if="perCaseTimestamps" class="text-body-small text-muted mt-1">
        {{ formatTimestamp(perCaseTimestamps.created_at) }}
        <span v-if="perCaseTimestamps.updated_at !== perCaseTimestamps.created_at">
          (edited {{ formatTimestamp(perCaseTimestamps.updated_at) }})
        </span>
      </div>
    </div>

    <!-- Delete confirmation dialog -->
    <v-dialog v-model="deleteDialogOpen" max-width="300">
      <v-card>
        <v-card-title class="text-title-large">Delete Comment</v-card-title>
        <v-card-text>
          Are you sure you want to delete this {{ deleteTarget }} comment?
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn variant="text" @click="deleteDialogOpen = false">Cancel</v-btn>
          <v-btn color="error" variant="flat" @click="executeDelete">Delete</v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch } from 'vue'
import { useAnnotations } from '../composables/useAnnotations'
import { getPerCaseByVariantId, variantKey } from '../composables/annotation-cache'
import { buildGetter } from '../composables/annotation-write-scope'
import { storedTargetOf, useStoredAnnotations } from '../composables/useStoredAnnotations'
import InlineEditableText from './InlineEditableText.vue'
import StoredAnnotationNotice from './StoredAnnotationNotice.vue'
import { COMMENT_PLACEHOLDERS } from '../config/commentConfig'
import type { Variant } from '../../../shared/types/api'
import type { CohortVariant } from '../../../shared/types/cohort'
import type { AnnotationScope } from '../../../shared/types/annotations'
import { mdiDelete } from '@mdi/js'
import { logService } from '../services/LogService'
import { usePermissions } from '../composables/usePermissions'

interface Props {
  variant: Variant | CohortVariant
  caseId: number | null
  mode: 'case' | 'cohort'
}

const props = defineProps<Props>()
const { canWrite } = usePermissions()

const {
  getAnnotations,
  upsertGlobalComment,
  upsertPerCaseComment,
  deleteGlobalComment,
  deletePerCaseComment
} = useAnnotations()

const globalSaving = ref(false)
const perCaseSaving = ref(false)
const deleteDialogOpen = ref(false)
const deleteTarget = ref<'global' | 'case'>('global')

const scope = (): AnnotationScope => (props.mode === 'case' ? 'case' : 'all')
const {
  state: storedState,
  retry,
  keepKnown
} = useStoredAnnotations(() => storedTargetOf(props.variant, props.caseId, scope()))

const build = buildGetter({})
/** The row edited here: sibling rows of one case share their coordinates. */
const rowKey = computed(() => {
  const { variant, caseId } = props
  const id = 'id' in variant ? variant.id : ''
  return `${build() ?? ''}:${caseId ?? ''}:${id}:${variantKey(variant)}`
})
/** Bound to the row the editor was rendered for: a late blur must not save on the next one. */
const saveFor = <T,>(save: (value: T) => Promise<boolean>): ((value: T) => Promise<boolean>) => {
  const row = rowKey.value
  return async (value) => row === rowKey.value && (await save(value))
}
const saveGlobal = computed(() => saveFor(handleGlobalSave))
const savePerCase = computed(() => saveFor(handlePerCaseSave))
// A question about one row's comment must not be answered for another's.
watch(rowKey, () => (deleteDialogOpen.value = false))

/** "Add a comment" only once it is known that there is none. */
const placeholder = (add: string): string =>
  storedState.value === 'ready' ? add : COMMENT_PLACEHOLDERS[storedState.value]

// Get comments from cache
const globalComment = keepKnown('global', () => {
  const annotations = getAnnotations(
    props.variant.chr,
    props.variant.pos,
    props.variant.ref,
    props.variant.alt
  )
  return annotations?.global?.global_comment ?? null
})

const perCaseEntry = computed(() => {
  const vid = 'id' in props.variant ? props.variant.id : undefined
  if (props.mode === 'case' && props.caseId !== null && typeof vid === 'number') {
    return getPerCaseByVariantId(props.caseId, vid, variantKey(props.variant)) ?? null
  }
  const annotations = getAnnotations(
    props.variant.chr,
    props.variant.pos,
    props.variant.ref,
    props.variant.alt
  )
  return annotations?.perCase ?? null
})

const perCaseComment = keepKnown('scoped', () => perCaseEntry.value?.per_case_comment ?? null)

// Get timestamps
const globalTimestamps = computed(() => {
  const annotations = getAnnotations(
    props.variant.chr,
    props.variant.pos,
    props.variant.ref,
    props.variant.alt
  )
  return annotations?.global
    ? {
        created_at: annotations.global.created_at,
        updated_at: annotations.global.updated_at
      }
    : null
})

const perCaseTimestamps = computed(() =>
  perCaseEntry.value
    ? {
        created_at: perCaseEntry.value.created_at,
        updated_at: perCaseEntry.value.updated_at
      }
    : null
)

// Save handlers: resolve false when nothing was saved, so the editor keeps the text
const handleGlobalSave = async (value: string | null): Promise<boolean> => {
  globalSaving.value = true
  try {
    return await upsertGlobalComment(
      props.variant.chr,
      props.variant.pos,
      props.variant.ref,
      props.variant.alt,
      value
    )
  } finally {
    globalSaving.value = false
  }
}

const handlePerCaseSave = async (value: string | null): Promise<boolean> => {
  if (props.caseId === null) return false

  // For Variant type, we have id directly
  // For CohortVariant, we don't have a per-case variant ID - this shouldn't be called in cohort mode
  if (props.mode === 'cohort') {
    logService.warn('Per-case comment save called in cohort mode', 'comments')
    return false
  }

  const variantId = (props.variant as Variant).id
  if (typeof variantId !== 'number') {
    logService.error('Variant ID not available for per-case comment', 'comments')
    return false
  }

  perCaseSaving.value = true
  try {
    return await upsertPerCaseComment(
      props.caseId,
      variantId,
      props.variant.chr,
      props.variant.pos,
      props.variant.ref,
      props.variant.alt,
      value
    )
  } finally {
    perCaseSaving.value = false
  }
}

// Delete confirmation
const confirmDeleteGlobal = () => {
  deleteTarget.value = 'global'
  deleteDialogOpen.value = true
}

const confirmDeletePerCase = () => {
  deleteTarget.value = 'case'
  deleteDialogOpen.value = true
}

const executeDelete = async () => {
  deleteDialogOpen.value = false

  if (deleteTarget.value === 'global') {
    globalSaving.value = true
    try {
      await deleteGlobalComment(
        props.variant.chr,
        props.variant.pos,
        props.variant.ref,
        props.variant.alt
      )
    } finally {
      globalSaving.value = false
    }
  } else {
    if (props.caseId === null) return

    const variantId = (props.variant as Variant).id
    if (typeof variantId !== 'number') {
      logService.error('Variant ID not available for per-case comment deletion', 'comments')
      return
    }

    perCaseSaving.value = true
    try {
      await deletePerCaseComment(
        props.caseId,
        variantId,
        props.variant.chr,
        props.variant.pos,
        props.variant.ref,
        props.variant.alt
      )
    } finally {
      perCaseSaving.value = false
    }
  }
}

// Format timestamp for display
const formatTimestamp = (timestamp: number): string => {
  return new Date(timestamp).toLocaleString()
}
</script>
