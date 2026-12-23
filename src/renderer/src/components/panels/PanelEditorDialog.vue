<template>
  <v-dialog
    :model-value="modelValue"
    max-width="900"
    persistent
    scrollable
    @update:model-value="emit('update:modelValue', $event)"
  >
    <v-card>
      <v-card-title class="d-flex align-center">
        <span>{{ editPanelId ? 'Edit Panel' : 'Create Panel' }}</span>
        <v-spacer />
        <v-btn
          aria-label="Close"
          :icon="mdiClose"
          variant="text"
          size="small"
          :disabled="saving"
          @click="mayClose() && close()"
        />
      </v-card-title>

      <!-- The dialog closes after the save: nothing typed meanwhile would be kept. -->
      <v-card-text ref="body" :inert="saving">
        <CommentConflictNotice
          v-if="record.conflict.value !== null"
          what="gene panel"
          :stored="record.conflict.value"
          @replace="replaceStored"
          @keep="record.keepStored()"
        />
        <!-- Panel metadata fields -->
        <v-row dense class="mb-3">
          <v-col cols="5">
            <v-text-field
              v-model="panelName"
              label="Panel Name"
              variant="outlined"
              density="compact"
              hide-details
              :rules="[nameRequired]"
            />
          </v-col>
          <v-col cols="3">
            <v-text-field
              v-model="panelVersion"
              label="Version"
              variant="outlined"
              density="compact"
              hide-details
              placeholder="e.g. 1.0"
            />
          </v-col>
          <v-col cols="4">
            <v-text-field
              v-model="panelDescription"
              label="Description"
              variant="outlined"
              density="compact"
              hide-details
            />
          </v-col>
        </v-row>

        <!-- Gene input row -->
        <div class="d-flex align-center ga-2 mb-3">
          <div class="flex-grow-1">
            <GeneAutocomplete @select="addGeneFromAutocomplete" />
          </div>
          <v-btn variant="outlined" density="compact" @click="pasteDialogOpen = true">
            Paste List
          </v-btn>
        </div>

        <!-- Gene validation table -->
        <v-table density="compact" class="gene-table">
          <thead>
            <tr>
              <th style="width: 48px">Status</th>
              <th>Symbol</th>
              <th>HGNC ID</th>
              <th>Full Name</th>
              <th>Locus</th>
              <th style="width: 120px">Action</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="validationResults.length === 0">
              <td colspan="6" class="text-center text-medium-emphasis py-4">
                Add genes using the search above or paste a list.
              </td>
            </tr>
            <tr v-for="(result, index) in validationResults" :key="index">
              <!-- Status icon -->
              <td>
                <v-icon
                  v-if="result.status === 'approved'"
                  color="success"
                  size="small"
                  :icon="mdiCheckCircle"
                />
                <v-icon
                  v-else-if="result.status === 'alias'"
                  color="warning"
                  size="small"
                  :icon="mdiAlertCircle"
                />
                <v-icon
                  v-else-if="result.status === 'ambiguous'"
                  color="warning"
                  size="small"
                  :icon="mdiAlertCircle"
                />
                <v-icon v-else color="error" size="small" :icon="mdiCloseCircle" />
              </td>

              <!-- Symbol -->
              <td>
                <template v-if="result.status === 'approved'">
                  <span class="font-weight-bold">{{ result.symbol }}</span>
                </template>
                <template v-else-if="result.status === 'alias'">
                  <span class="text-decoration-line-through text-medium-emphasis">{{
                    result.input
                  }}</span>
                  <span class="ml-1 text-caption">
                    Alias for
                    <span class="font-weight-bold">{{ result.currentSymbol }}</span>
                  </span>
                </template>
                <template v-else-if="result.status === 'unknown'">
                  <span class="text-error">{{ result.input }}</span>
                </template>
                <template v-else>
                  {{ result.input }}
                </template>
              </td>

              <!-- HGNC ID -->
              <td>{{ result.hgncId ?? '-' }}</td>

              <!-- Full Name -->
              <td>{{ result.name ?? '-' }}</td>

              <!-- Locus -->
              <td>{{ result.locusGroup ?? '-' }}</td>

              <!-- Action -->
              <td>
                <div class="d-flex align-center ga-1">
                  <v-btn
                    v-if="result.status === 'alias'"
                    size="x-small"
                    variant="text"
                    color="primary"
                    @click="acceptAlias(index)"
                  >
                    Accept
                  </v-btn>
                  <v-select
                    v-if="result.status === 'ambiguous' && result.candidates"
                    :items="result.candidates"
                    item-title="symbol"
                    return-object
                    density="compact"
                    variant="outlined"
                    hide-details
                    placeholder="Choose..."
                    class="ambiguous-select"
                    @update:model-value="
                      (chosen: { symbol: string; hgncId: string } | null) =>
                        chosen && resolveAmbiguous(index, chosen)
                    "
                  />
                  <v-btn
                    aria-label="Remove result"
                    size="x-small"
                    variant="text"
                    color="error"
                    :icon="mdiClose"
                    @click="removeResult(index)"
                  />
                </div>
              </td>
            </tr>
          </tbody>
        </v-table>

        <!-- Summary line -->
        <div v-if="validationResults.length > 0" class="text-caption mt-2">
          {{ approvedCount }} approved<template v-if="aliasCount > 0"
            >, {{ aliasCount }} alias</template
          ><template v-if="ambiguousCount > 0">, {{ ambiguousCount }} ambiguous</template
          ><template v-if="unknownCount > 0">, {{ unknownCount }} unknown</template>
        </div>
        <div v-if="validationResults.length > 0 && !canSave" class="text-caption text-warning mt-1">
          Resolve all aliases and ambiguous entries before saving.
        </div>
      </v-card-text>

      <v-alert
        v-if="errorMessage !== ''"
        type="error"
        variant="tonal"
        density="compact"
        class="mx-4 mb-2 flex-grow-0"
        data-testid="panel-editor-error"
      >
        {{ errorMessage }}
      </v-alert>
      <v-card-actions>
        <v-spacer />
        <v-btn variant="text" :disabled="saving" @click="close">Cancel</v-btn>
        <v-btn
          color="primary"
          variant="flat"
          :disabled="!panelName.trim() || !canSave || !editable"
          :loading="saving"
          @click="save"
        >
          Save
        </v-btn>
      </v-card-actions>
    </v-card>

    <!-- Paste sub-dialog -->
    <v-dialog v-model="pasteDialogOpen" max-width="500">
      <v-card>
        <v-card-title>Paste Gene List</v-card-title>
        <v-card-text>
          <v-textarea
            v-model="pasteText"
            label="Gene symbols"
            placeholder="BRCA1&#10;BRCA2&#10;TP53&#10;ATM"
            variant="outlined"
            density="compact"
            rows="8"
            hide-details
          />
          <v-alert
            v-if="pasteError !== ''"
            type="error"
            variant="tonal"
            density="compact"
            class="mt-3"
            data-testid="panel-paste-error"
          >
            {{ pasteError }}
          </v-alert>
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn variant="text" @click="pasteDialogOpen = false">Cancel</v-btn>
          <v-btn color="primary" variant="flat" :loading="validating" @click="validateAndAddPasted">
            Validate &amp; Add
          </v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>
  </v-dialog>
</template>

<script setup lang="ts">
import { computed, ref, watch, type ComponentPublicInstance } from 'vue'
import GeneAutocomplete from './GeneAutocomplete.vue'
import CommentConflictNotice from '../CommentConflictNotice.vue'
import { useRecordDraft } from '../../composables/useRecordDraft'
import { useDialogClose } from '../../composables/useDialogClose'
import { useUnsavedText } from '../../composables/useTypedText'
import { useGeneValidation } from '../../composables/useGeneValidation'
import { createOnce } from '../../composables/createOnce'
import { usePanelManager, type PanelGene } from '../../composables/usePanelManager'
import { useApiService } from '../../composables/useApiService'
import { unwrapIpcResult } from '../../../../shared/types/errors'
import { describeFailure, formatError, isFromOtherDatabase } from '../../utils/ipc-result'
import type { ApprovedGene, ValidationResult } from '../../composables/useGeneValidation'
import { mdiClose, mdiCheckCircle, mdiAlertCircle, mdiCloseCircle } from '@mdi/js'
import { logService } from '../../services/LogService'

const props = defineProps<{
  modelValue: boolean
  editPanelId: number | null
}>()

const emit = defineEmits<{
  'update:modelValue': [value: boolean]
  saved: []
}>()

const {
  validationResults,
  validating,
  parseGeneText,
  validateSymbols,
  resetValidation,
  acceptAlias,
  removeResult,
  resolveAmbiguous,
  approvedCount,
  aliasCount,
  ambiguousCount,
  unknownCount,
  canSave,
  approvedGenes
} = useGeneValidation()

const { createPanel, updatePanel, deletePanel, setGenes, getGenes } = usePanelManager()
const { api } = useApiService()

const panelName = ref('')
const panelVersion = ref('')
const panelDescription = ref('')
const saving = ref(false)
const pasteDialogOpen = ref(false)
const pasteText = ref('')
const pasteError = ref('')
const errorMessage = ref('')
/** False until an edited panel is fully loaded: saving earlier would overwrite it. */
const editable = ref(true)
/**
 * A panel this dialog created but could neither fill nor remove again. Saving
 * once more completes it instead of creating a second one.
 */
const unfinishedPanelId = ref<number | null>(null)
const targetPanelId = computed(() => props.editPanelId ?? unfinishedPanelId.value)

/**
 * One per opening of the dialog. Answers that arrive after it was closed or
 * opened for another panel belong to the old session and are dropped.
 */
let session = 0
const creator = () => createOnce(async () => unwrapIpcResult(await api!.panels.list()))
let createOnly = creator()

interface StoredPanel {
  name: string
  version: string | null
  description: string | null
  genes: PanelGene[]
}
const symbolsOf = (genes: PanelGene[]): string => genes.map((gene) => gene.symbol).join(', ')

const textOf = ({ name, version, description, genes }: StoredPanel): string =>
  [
    name,
    version !== null && version !== '' && `Version ${version}`,
    description,
    `${genes.length} gene(s): ${symbolsOf([...genes].sort((a, b) => a.symbol.localeCompare(b.symbol)))}`
  ]
    .filter(Boolean)
    .join('\n')

const enteredText = (): string =>
  textOf({
    name: panelName.value.trim(),
    version: panelVersion.value.trim(),
    description: panelDescription.value.trim(),
    genes: approvedGenes.value
  })

const record = useRecordDraft<StoredPanel>({
  what: 'gene panel',
  kind: 'panels',
  id: () => (props.modelValue ? targetPanelId.value : null),
  read: async (panelId) => {
    const panel = unwrapIpcResult(await api!.panels.get(panelId))
    if (panel === null) throw new Error('This panel no longer exists.')
    const { name, version, description } = panel
    return { name, version, description, genes: await getGenes(panelId) }
  },
  textOf,
  fill: async ({ name, version, description, genes }) => {
    const current = session
    editable.value = false
    panelName.value = name ?? ''
    panelVersion.value = version ?? ''
    panelDescription.value = description ?? ''
    await validateSymbols(genes.map((gene) => gene.symbol))
    if (current === session) editable.value = true
  },
  mine: enteredText,
  entered: () =>
    JSON.stringify([
      panelName.value,
      panelVersion.value,
      panelDescription.value,
      validationResults.value
    ])
})

const body = ref<ComponentPublicInstance | null>(null)
function unsavedText(): string | null {
  if (!editable.value) return null
  const text = enteredText()
  const none = { name: '', version: null, description: null, genes: [] }
  return text === textOf(record.stored.value ?? none) ? null : text
}
useUnsavedText(
  computed(() => (body.value?.$el as HTMLElement | undefined) ?? null),
  unsavedText
)
const mayClose = useDialogClose({
  isSaving: () => saving.value,
  isDirty: () => unsavedText() !== null
})

function replaceStored(): Promise<void> {
  record.markSeen()
  return save()
}

const nameRequired = (v: string): boolean | string => (v && v.trim() !== '') || 'Name is required'

// Initialize when dialog opens
watch(
  () => props.modelValue,
  async (visible) => {
    reset()
    if (!visible || props.editPanelId === null || !api) return

    // Edit mode: load existing panel metadata and genes
    const current = session
    const panelId = props.editPanelId
    editable.value = false
    try {
      const stored = await record.read(panelId)
      if (current === session) await record.open(stored)
    } catch (e) {
      if (current !== session) return
      const message = formatError(e)
      logService.error('Failed to load panel for editing: ' + message, 'panels')
      errorMessage.value = `The panel could not be loaded: ${message}`
    }
  }
)

function addGeneFromAutocomplete(payload: { symbol: string; hgncId: string; name: string }): void {
  // Deduplicate: skip if already in results
  const exists = validationResults.value.some(
    (r) => r.symbol === payload.symbol || r.input === payload.symbol
  )
  if (exists) return

  const result: ValidationResult = {
    input: payload.symbol,
    status: 'approved',
    symbol: payload.symbol,
    hgncId: payload.hgncId,
    name: payload.name
  }
  validationResults.value.push(result)
}

async function validateAndAddPasted(): Promise<void> {
  const symbols = parseGeneText(pasteText.value)
  if (symbols.length === 0) return

  // Filter out symbols already in results
  const existingSymbols = new Set(validationResults.value.map((r) => r.symbol ?? r.input))
  const newSymbols = symbols.filter((s) => !existingSymbols.has(s))
  if (newSymbols.length === 0) {
    pasteDialogOpen.value = false
    pasteText.value = ''
    return
  }

  const current = session
  const previousResults = validationResults.value.slice()
  let results: ValidationResult[]
  pasteError.value = ''
  try {
    results = await validateSymbols(newSymbols)
  } catch (e) {
    if (current === session) {
      pasteError.value = `The genes could not be checked: ${formatError(e)}`
    }
    return
  }
  if (current !== session) return
  const combined = [...previousResults, ...results]
  const seenKeys = new Set<string>()
  const mergedResults: ValidationResult[] = []
  for (const r of combined) {
    const key = r.hgncId ?? r.symbol ?? r.input
    if (key == null || !seenKeys.has(key)) {
      if (key != null) seenKeys.add(key)
      mergedResults.push(r)
    }
  }
  validationResults.value = mergedResults

  pasteDialogOpen.value = false
  pasteText.value = ''
}

async function save(): Promise<void> {
  const name = panelName.value.trim()
  if (!name || !canSave.value || !editable.value || saving.value) return

  const metadata = {
    name,
    description: panelDescription.value.trim() || null,
    version: panelVersion.value.trim() || null
  }
  // Plain copies: Vue reactive Proxies can't be structured-cloned by Electron IPC
  const genes = approvedGenes.value.map((g) => ({ ...g }))

  saving.value = true
  errorMessage.value = ''
  try {
    if (targetPanelId.value !== null) {
      await record.requireSeen()
      await updatePanel(targetPanelId.value, metadata)
      // Should the genes fail, trying again does not meet a stranger's change.
      if (record.stored.value) record.markSeen({ ...record.stored.value, ...metadata })
      await setGenes(targetPanelId.value, genes)
    } else {
      await createWithGenes(metadata, genes)
    }
  } catch (e) {
    errorMessage.value = describeFailure('The panel was not saved', e)
    if (unfinishedPanelId.value !== null) {
      errorMessage.value += ` A panel "${name}" without genes exists now. It does not restrict results. Save again to complete it, or delete it.`
    }
    return
  } finally {
    saving.value = false
  }
  emit('saved')
  close()
}

/**
 * Create a panel together with its genes. An empty panel does not restrict
 * anything, so one whose genes cannot be stored is removed again.
 */
async function createWithGenes(
  metadata: { name: string; description: string | null; version: string | null },
  genes: ApprovedGene[]
): Promise<void> {
  const { record: panel, isFound } = await createOnly(
    (stored) => stored.name === metadata.name && stored.gene_count === 0,
    async () => {
      const id = await createPanel({ ...metadata, source: 'manual' })
      if (id === undefined) throw new Error('No database connection.')
      return { id }
    }
  )
  const panelId = panel.id
  try {
    if (isFound) await updatePanel(panelId, metadata)
    await setGenes(panelId, genes)
  } catch (e) {
    if (isFromOtherDatabase(e)) throw e
    try {
      await deletePanel(panelId)
    } catch {
      // Logged by deletePanel; save() names the leftover panel.
      unfinishedPanelId.value = panelId
      record.markSeen({ ...metadata, genes: [] })
    }
    throw e
  }
}

function reset(): void {
  session++
  createOnly = creator()
  pasteDialogOpen.value = false
  pasteText.value = ''
  pasteError.value = ''
  errorMessage.value = ''
  panelName.value = ''
  panelVersion.value = ''
  panelDescription.value = ''
  unfinishedPanelId.value = null
  record.forget()
  editable.value = true
  resetValidation()
}

function close(): void {
  reset()
  emit('update:modelValue', false)
}
</script>

<style scoped>
.gene-table {
  max-height: 400px;
  overflow-y: auto;
}

.ambiguous-select {
  max-width: 180px;
}
</style>
