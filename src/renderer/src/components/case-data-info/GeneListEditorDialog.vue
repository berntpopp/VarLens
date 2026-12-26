<template>
  <v-dialog
    :model-value="modelValue"
    max-width="640"
    persistent
    @update:model-value="$emit('update:modelValue', $event)"
  >
    <v-card>
      <v-card-title class="d-flex align-center">
        <span>{{ editingGeneList ? 'Edit Gene List' : 'Create Gene List' }}</span>
        <v-spacer />
        <v-btn
          aria-label="Close"
          :icon="mdiClose"
          variant="text"
          size="small"
          :disabled="savingGeneList"
          @click="mayClose() && $emit('update:modelValue', false)"
        />
      </v-card-title>
      <!-- The dialog closes after the save: nothing typed meanwhile would be kept. -->
      <v-card-text :inert="savingGeneList">
        <v-alert
          v-if="errorMessage !== null"
          type="error"
          variant="tonal"
          density="compact"
          class="mb-3"
          data-testid="gene-list-error"
        >
          {{ errorMessage }}
        </v-alert>
        <RecordNotice what="gene list" :record="record" @replace="replaceStored" />
        <v-text-field
          v-model="geneListName"
          label="List name"
          variant="outlined"
          density="compact"
          class="mb-3"
          hide-details
        />
        <v-text-field
          v-model="geneListDescription"
          label="Description (optional)"
          variant="outlined"
          density="compact"
          class="mb-3"
          hide-details
        />
        <v-textarea
          v-model="geneListGenesText"
          label="Genes (one per line, or comma/semicolon separated)"
          placeholder="BRCA1&#10;BRCA2&#10;TP53&#10;ATM"
          variant="outlined"
          density="compact"
          rows="8"
          hide-details
        />
        <div class="text-caption text-medium-emphasis mt-1" data-testid="gene-list-count">
          {{ geneCountText }}
        </div>
        <div
          v-if="unknownSymbols.length > 0"
          class="text-caption text-error mt-1"
          role="alert"
          data-testid="gene-list-unknown"
        >
          Not recognised as HGNC gene symbols: {{ unknownSymbols.join(', ') }}. Remove or correct
          them to save.
        </div>
      </v-card-text>
      <v-card-actions>
        <v-btn
          v-if="editingGeneList"
          color="error"
          variant="text"
          :disabled="savingGeneList || !isConflictRead || record.isDeleted.value"
          @click="deleteCurrentGeneList"
        >
          Delete list
        </v-btn>
        <v-spacer />
        <v-btn variant="text" :disabled="savingGeneList" @click="$emit('update:modelValue', false)">
          Cancel
        </v-btn>
        <v-btn
          color="primary"
          variant="flat"
          :disabled="
            !geneListName.trim() ||
            unknownSymbols.length > 0 ||
            genesMissing ||
            record.isBlocked.value
          "
          :loading="savingGeneList"
          @click="saveGeneList"
        >
          Save
        </v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>
</template>

<script setup lang="ts">
import { ref, computed, watch } from 'vue'
import RecordNotice from '../RecordNotice.vue'
import { useApiService } from '../../composables/useApiService'
import { useReadPause } from '../../composables/useReadPause'
import { useRecordDraft } from '../../composables/useRecordDraft'
import { createOnce } from '../../composables/createOnce'
import { useDialogClose } from '../../composables/useDialogClose'
import { useDebounce } from '../../composables/useDebounce'
import { mdiClose } from '@mdi/js'
import { logService } from '../../services/LogService'
import { describeFailure, formatError, isFromOtherDatabase } from '../../utils/ipc-result'
import { unwrapIpcResult } from '../../../../shared/types/errors'

interface GeneListItem {
  id: number
  name: string
  gene_count: number
}

const props = defineProps<{
  modelValue: boolean
  geneLists: GeneListItem[]
  editGeneListId: number | null
}>()

const emit = defineEmits<{
  'update:modelValue': [value: boolean]
  saved: [payload: { listId: number; geneLists: GeneListItem[] }]
  deleted: [payload: { geneLists: GeneListItem[] }]
}>()

const editingGeneList = ref<number | null>(null)
const storedList = computed(() => props.geneLists.find((list) => list.id === editingGeneList.value))
const geneListName = ref('')
const geneListDescription = ref('')
const geneListGenesText = ref('')
/** The genes as stored when they were put into the text field. */
const filledWith = ref('')
const savingGeneList = ref(false)
const mayClose = useDialogClose({
  isSaving: () => savingGeneList.value,
  isDirty: () =>
    geneListName.value !== (storedList.value?.name ?? '') ||
    geneListDescription.value !== '' ||
    geneListGenesText.value !== filledWith.value
})
/** Why the last load, save or delete failed; the dialog stays open with it. */
const errorMessage = ref<string | null>(null)
/** The stored genes are not in the text field (yet): saving would erase them. */
const genesMissing = ref(false)

function showError(what: string, error: unknown): void {
  errorMessage.value = describeFailure(what, error)
  logService.error(errorMessage.value, 'gene-list')
}

const parsedGenes = computed(() => parseGeneText(geneListGenesText.value))
/** Symbols the gene reference does not know (validated against HGNC). */
const unknownSymbols = ref<string[]>([])
const validatedFor = ref<string | null>(null)

const geneCountText = computed(() => {
  const total = parsedGenes.value.length
  if (validatedFor.value !== parsedGenes.value.join(',')) return `${total} gene(s) entered`
  return `${total - unknownSymbols.value.length} of ${total} gene(s) recognized`
})

function parseGeneText(text: string): string[] {
  return text
    .split(/[\n,;]+/)
    .map((g) => g.trim().toUpperCase())
    .filter((g) => g !== '')
}

const { api } = useApiService()
const creator = () => createOnce(async () => unwrapIpcResult(await api!.geneLists.list()))
/** Renewed when the dialog opens. */
let createList = creator()

/**
 * Check symbols against the bundled gene reference (same service as the
 * panel editor). Returns the unknown ones; on a lookup failure nothing is
 * flagged so an unavailable reference never blocks editing.
 */
async function findUnknownSymbols(genes: string[]): Promise<string[]> {
  if (!api || genes.length === 0) return []
  try {
    const results = unwrapIpcResult(await api.panels.validateSymbols(genes))
    return results.filter((r) => r.status === 'unknown').map((r) => r.input)
  } catch (e) {
    if (isFromOtherDatabase(e)) throw e // saving must not go on
    logService.warn('Gene symbol validation failed: ' + formatError(e), 'gene-list')
    return []
  }
}

async function validateGenes(): Promise<string[]> {
  const genes = parsedGenes.value
  const unknown = await findUnknownSymbols(genes)
  if (genes.join(',') === parsedGenes.value.join(',')) {
    unknownSymbols.value = unknown
    validatedFor.value = genes.join(',')
  }
  return unknown
}

const { debouncedFn: debouncedValidate } = useDebounce(
  () => void validateGenes().catch(() => undefined),
  400
)
watch(geneListGenesText, () => {
  unknownSymbols.value = []
  validatedFor.value = null
  debouncedValidate()
})

// Initialize dialog state when opened
watch(
  () => props.modelValue,
  (visible) => {
    record.forget()
    if (!visible) return
    createList = creator()
    errorMessage.value = null
    genesMissing.value = false
    filledWith.value = ''
    if (props.editGeneListId != null) {
      const gl = props.geneLists.find((g) => g.id === props.editGeneListId)
      if (gl != null) {
        editingGeneList.value = gl.id
        geneListName.value = gl.name
        geneListDescription.value = ''
        geneListGenesText.value = ''
        void loadGenes(gl.id)
      }
    } else {
      editingGeneList.value = null
      geneListName.value = ''
      geneListDescription.value = ''
      geneListGenesText.value = ''
    }
  }
)

const textOfGenes = (genes: string[]): string =>
  `${genes.length} gene(s): ${[...genes].sort().join(', ')}`

/** An existing list; its name cannot be changed here. */
const record = useRecordDraft<string[]>({
  what: 'gene list',
  kind: 'gene-lists',
  id: () => (props.modelValue ? editingGeneList.value : null),
  read: async (listId) => {
    const { getGenes, list } = api!.geneLists
    const genes = unwrapIpcResult(await getGenes(listId))
    // None: also the answer for a list that is not there.
    const isListed = async () => unwrapIpcResult(await list()).some(({ id }) => id === listId)
    return genes.length > 0 || (await isListed()) ? genes : null
  },
  textOf: textOfGenes,
  valuesOf: (genes) => ({ genes }),
  fill: (genes) => {
    filledWith.value = geneListGenesText.value = genes.join('\n')
  },
  mine: () => textOfGenes(parsedGenes.value),
  entered: () => geneListGenesText.value
})

/** Deleting the list deletes what the notice shows, so not before it can be read. */
const isConflictRead = useReadPause(() => record.conflict.value)

function replaceStored(): Promise<void> {
  record.markSeen()
  return saveGeneList()
}

async function loadGenes(listId: number): Promise<void> {
  if (!api) return
  genesMissing.value = true
  try {
    const genes = unwrapIpcResult(await api.geneLists.getGenes(listId))
    if (editingGeneList.value !== listId) return
    await record.open(genes)
    genesMissing.value = false
  } catch (e) {
    if (editingGeneList.value === listId) showError('The genes could not be loaded', e)
  }
}

async function saveGeneList(): Promise<void> {
  const name = geneListName.value.trim()
  if (name === '' || !api || genesMissing.value || savingGeneList.value) return
  savingGeneList.value = true
  errorMessage.value = null
  try {
    if ((await validateGenes()).length > 0) return
    const geneListsApi = api.geneLists
    let listId: number
    if (editingGeneList.value != null) {
      listId = editingGeneList.value
    } else {
      const { record: created } = await createList(
        (list) => list.name === name && list.gene_count === 0,
        async () =>
          unwrapIpcResult(await geneListsApi.create(name, geneListDescription.value.trim() || null))
      )
      listId = created.id
      // Trying again after a failure below must not create a second list.
      editingGeneList.value = listId
      record.markSeen([])
    }
    const genes = parseGeneText(geneListGenesText.value)
    await record.save(async (expected) =>
      unwrapIpcResult(await geneListsApi.setGenes(listId, genes, expected))
    )

    const updatedLists = unwrapIpcResult(await geneListsApi.list())
    emit('saved', { listId, geneLists: updatedLists })
    emit('update:modelValue', false)
  } catch (e) {
    showError('The gene list was not saved', e)
  } finally {
    savingGeneList.value = false
  }
}

async function deleteCurrentGeneList(): Promise<void> {
  const listId = editingGeneList.value
  if (listId == null || !api) return
  try {
    await record.remove(
      async (expected) => unwrapIpcResult(await api.geneLists.delete(listId, expected)),
      'Its genes were changed meanwhile. Check them and delete it again.'
    )
    const updatedLists = unwrapIpcResult(await api.geneLists.list())
    emit('deleted', { geneLists: updatedLists })
    emit('update:modelValue', false)
  } catch (e) {
    showError('The gene list was not deleted', e)
  }
}
</script>
