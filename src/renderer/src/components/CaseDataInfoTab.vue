<template>
  <div v-if="loading" class="d-flex justify-center pa-4" data-testid="case-data-info-tab">
    <v-progress-circular indeterminate size="24" />
  </div>
  <div v-else data-testid="case-data-info-tab">
    <!-- Import Information (read-only) -->
    <div class="text-subtitle-2 text-medium-emphasis mb-2">
      <v-icon size="small" class="mr-1" :icon="mdiFileImportOutline" />
      Import Information
    </div>
    <v-row dense class="mb-4">
      <v-col cols="6">
        <v-text-field
          :model-value="dataInfo?.import_file_name ?? 'Unknown'"
          label="Source file"
          variant="outlined"
          density="compact"
          readonly
          hide-details
        />
      </v-col>
      <v-col cols="6">
        <v-text-field
          :model-value="dataInfo?.import_file_type ?? 'Unknown'"
          label="File format"
          variant="outlined"
          density="compact"
          readonly
          hide-details
        />
      </v-col>
    </v-row>
    <KeptFieldsList :field-dictionary="dataInfo?.field_dictionary" />

    <!-- Platform -->
    <div class="text-subtitle-2 text-medium-emphasis mb-2">
      <v-icon size="small" class="mr-1" :icon="mdiChip" />
      Sequencing Platform
    </div>
    <v-row dense class="mb-4">
      <v-col cols="6">
        <v-combobox
          v-model="platform"
          label="Platform"
          :items="platformSuggestions"
          variant="outlined"
          density="compact"
          hide-details
          clearable
          placeholder="e.g. Exome, Genome, Panel"
          @update:model-value="onPlatformChange"
          @update:menu="onMenu('platform', $event)"
          @blur="savePlatformNow"
        />
      </v-col>
      <v-col cols="6">
        <v-text-field
          v-model="platformDetails"
          label="Platform details"
          placeholder="e.g. Twist Exome v2.0, Illumina NovaSeq"
          variant="outlined"
          density="compact"
          hide-details
          @blur="save"
        />
      </v-col>
    </v-row>

    <DataInfoConflicts
      :conflicts="shownConflicts"
      :fields="['platform', 'platform_details']"
      @replace="replaceConflict"
      @keep="keepStored"
    />

    <!-- External IDs -->
    <ExternalIdsEditor
      :external-ids="externalIds"
      :id-type-suggestions="idTypeSuggestions"
      :add="addExternalId"
      @delete="deleteExternalId"
    />

    <!-- Pre-filtering -->
    <PrefilteringSection
      v-model:af-filter="afFilter"
      v-model:quality-filter="qualityFilter"
      v-model:selected-gene-list-id="selectedGeneListId"
      v-model:selected-region-file-id="selectedRegionFileId"
      :gene-list-items="geneListItems"
      :region-file-items="regionFileItems"
      @save="save"
      @open-gene-list-editor="openGeneListEditor"
      @menu="onMenu"
      @open-region-file-import="openRegionFileImport"
    />

    <DataInfoConflicts
      :conflicts="shownConflicts"
      :fields="['af_filter', 'quality_filter', 'gene_list_id', 'region_file_id']"
      @replace="replaceConflict"
      @keep="keepStored"
    />

    <!-- Notes -->
    <div class="text-subtitle-2 text-medium-emphasis mb-2">
      <v-icon size="small" class="mr-1" :icon="mdiNoteTextOutline" />
      Data Notes
    </div>
    <v-textarea
      v-model="dataNotes"
      label="Additional notes about data provenance"
      placeholder="e.g. Reanalysis of sample X from 2024, subset of WGS data"
      variant="outlined"
      density="compact"
      hide-details
      rows="2"
      auto-grow
      @blur="save"
    />

    <DataInfoConflicts
      :conflicts="shownConflicts"
      :fields="['data_notes']"
      @replace="replaceConflict"
      @keep="keepStored"
    />

    <!-- Gene List Editor Dialog -->
    <GeneListEditorDialog
      v-model="geneListDialog"
      :gene-lists="geneLists"
      :edit-gene-list-id="editGeneListId"
      @saved="onGeneListSaved"
      @deleted="onGeneListDeleted"
    />

    <!-- Region File Import Dialog -->
    <RegionFileImportDialog v-model="regionFileDialog" @imported="onRegionFileImported" />
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, onBeforeUnmount } from 'vue'
import DataInfoConflicts from './case-data-info/DataInfoConflicts.vue'
import { useQuery } from '@pinia/colada'
import ExternalIdsEditor from './case-data-info/ExternalIdsEditor.vue'
import GeneListEditorDialog from './case-data-info/GeneListEditorDialog.vue'
import PrefilteringSection from './case-data-info/PrefilteringSection.vue'
import KeptFieldsList from './case-data-info/KeptFieldsList.vue'
import RegionFileImportDialog from './case-data-info/RegionFileImportDialog.vue'
import { mdiChip, mdiFileImportOutline, mdiNoteTextOutline } from '@mdi/js'
import { useReadValue } from '../composables/read-values'
import { notSaved, unwrapSaved } from '../composables/refused-saves'
import { expectedOf, type SeenComments } from '../composables/useCommentDraft'
import { useDataInfoForm, type DataInfoField } from '../composables/useDataInfoForm'
import { useSaveErrorSnack } from '../composables/useSaveErrorSnack'
import type { IpcResult } from '../../../shared/types/errors'
import type { CaseExternalId } from '../../../shared/types/api'
import { isInternalCaseExternalIdType } from '../../../shared/filters/case-filter-snapshot'
import { caseDataInfoQuery } from '../queries/case-data-info'
import { queryApi } from '../queries/gate'
import { refetchAfterWrite } from '../queries/invalidation'
import { queryKeys } from '../queries/keys'
import { openDatabaseCheck } from '../stores/databaseStore'

const props = defineProps<{
  caseId: number
}>()

interface GeneListItem {
  id: number
  name: string
  gene_count: number
}

interface RegionFileItem {
  id: number
  name: string
  region_count: number
  total_bases: number
}

const DEFAULT_PLATFORMS = ['Exome', 'Genome', 'Targeted Panel']

const { data: loaded, isPending: loading } = useQuery(() => caseDataInfoQuery(props.caseId))

const dataInfo = computed(() => loaded.value?.dataInfo ?? null)
const externalIds = computed(() =>
  (loaded.value?.externalIds ?? []).filter((item) => !isInternalCaseExternalIdType(item.id_type))
)
const idTypeSuggestions = computed(() => loaded.value?.idTypes ?? [])
const platformSuggestions = computed(() =>
  [...new Set([...DEFAULT_PLATFORMS, ...(loaded.value?.platforms ?? [])])].sort()
)
const geneLists = computed<GeneListItem[]>(() => loaded.value?.geneLists ?? [])
const regionFiles = computed<RegionFileItem[]>(() => loaded.value?.regionFiles ?? [])

const {
  platform,
  platformDetails,
  afFilter,
  qualityFilter,
  dataNotes,
  selectedGeneListId,
  selectedRegionFileId,
  conflicts,
  isReady: isFormReady,
  onMenu,
  save: saveForm,
  keepStored,
  replaceStored
} = useDataInfoForm(
  () => props.caseId,
  () => loaded.value?.dataInfo
)

const geneListDialog = ref(false)
const editGeneListId = ref<number | null>(null)
const regionFileDialog = ref(false)
/** The case a child dialog was opened for; its result is ignored for any other. */
const dialogCaseId = ref<number | null>(null)

const geneListItems = computed(() =>
  geneLists.value.map((gl) => ({
    text: `${gl.name} (${gl.gene_count} genes)`,
    value: gl.id
  }))
)

const regionFileItems = computed(() =>
  regionFiles.value.map((rf) => ({
    text: `${rf.name} (${rf.region_count} regions)`,
    value: rf.id
  }))
)

let platformDebounce: ReturnType<typeof setTimeout> | null = null

function cancelPlatformDebounce(): void {
  if (platformDebounce !== null) clearTimeout(platformDebounce)
  platformDebounce = null
}

watch(
  () => props.caseId,
  () => {
    cancelPlatformDebounce()
    geneListDialog.value = false
    editGeneListId.value = null
    regionFileDialog.value = false
    dialogCaseId.value = null
  }
)

const reportSaveError = useSaveErrorSnack('case-data-info')

const reportFormError = (e: unknown): void => reportSaveError('save the data info', e)
const save = (): Promise<void> => saveForm().catch(reportFormError)
const replaceConflict = (field: DataInfoField): Promise<void> =>
  replaceStored(field).catch(reportFormError)

/** A stored value in words: gene lists and region files are stored by id. */
function nameOf(field: DataInfoField, stored: string | null): string | null {
  const items = { gene_list_id: geneListItems.value, region_file_id: regionFileItems.value }
  if (field !== 'gene_list_id' && field !== 'region_file_id') return stored
  return items[field].find((item) => String(item.value) === stored)?.text ?? stored
}
const shownConflicts = computed(() =>
  conflicts.value.map(({ field, stored }) => ({ field, stored: nameOf(field, stored) }))
)

const shownIds = useReadValue(
  () => loaded.value?.externalIds,
  () => props.caseId
)
/** The user stored this ID of the type. */
const ownId = (idType: string, idValue: string): void =>
  shownIds.own((ids) => [
    ...ids.filter((item) => item.id_type !== idType),
    { id_type: idType, id_value: idValue } as CaseExternalId
  ])

/** Run an external-id write for the current case, then refetch its data. True when written. */
async function writeExternalId(
  action: string,
  /** Shown when somebody else changed it: nothing was written then. */
  refusal: string,
  run: (caseId: number) => Promise<IpcResult<unknown>>,
  onSaved = (): void => {}
): Promise<boolean> {
  const caseId = props.caseId
  if (!isFormReady(caseId)) return false
  const key = queryKeys.caseDataInfo(caseId)
  try {
    await unwrapSaved(await run(caseId), refusal, () => refetchAfterWrite(key))
    if (caseId === props.caseId) onSaved()
    await refetchAfterWrite(key)
    return true
  } catch (e) {
    reportSaveError(action, e)
    return false
  }
}

/** Replaces an ID of this type only if it is a `seen` one. */
function addExternalId(idType: string, idValue: string, seen: SeenComments): Promise<boolean> {
  const expected = { id_value: expectedOf(seen) }
  return writeExternalId(
    'add the external ID',
    notSaved('ID of this type'),
    (caseId) => queryApi().caseMetadata.upsertExternalId(caseId, idType, idValue, expected),
    () => ownId(idType, idValue)
  )
}

function deleteExternalId(idType: string): Promise<boolean> {
  const shown = shownIds.read()?.find((item) => item.id_type === idType)
  // None: it has just come, and is refused as well.
  const expected = { id_value: [shown?.id_value ?? null] }
  return writeExternalId(
    'delete the external ID',
    'It was changed meanwhile. Check it and delete it again.',
    (caseId) => queryApi().caseMetadata.deleteExternalId(caseId, idType, expected)
  )
}

// Platform combobox: debounced, so typing does not save on every keystroke.
function onPlatformChange(): void {
  cancelPlatformDebounce()
  const caseId = props.caseId
  if (!isFormReady(caseId)) return
  platformDebounce = setTimeout(() => {
    platformDebounce = null
    if (caseId === props.caseId) void save()
  }, 500)
}

/** Left before the pause: saved at once, or it would be lost with the tab. */
function savePlatformNow(): void {
  if (platformDebounce === null) return
  cancelPlatformDebounce()
  void save()
}

function openGeneListEditor(): void {
  if (!isFormReady()) return
  dialogCaseId.value = props.caseId
  editGeneListId.value = selectedGeneListId.value
  geneListDialog.value = true
}

function openRegionFileImport(): void {
  if (!isFormReady()) return
  dialogCaseId.value = props.caseId
  regionFileDialog.value = true
}

/**
 * A child dialog changed the gene lists or region files: reload them, apply
 * the selection it made and save. Ignored if the case changed meanwhile.
 */
async function applyDialogResult(select: () => void): Promise<void> {
  const caseId = dialogCaseId.value
  if (caseId === null || !isFormReady(caseId)) return
  dialogCaseId.value = null
  const isSameDatabase = openDatabaseCheck()
  await refetchAfterWrite(queryKeys.caseDataInfo(caseId))
  if (!isSameDatabase() || !isFormReady(caseId)) return
  select()
  await save()
}

function onGeneListSaved(payload: { listId: number }): Promise<void> {
  return applyDialogResult(() => (selectedGeneListId.value = payload.listId))
}

function onGeneListDeleted(): Promise<void> {
  return applyDialogResult(() => (selectedGeneListId.value = null))
}

function onRegionFileImported(payload: { regionFileId: number }): Promise<void> {
  return applyDialogResult(() => (selectedRegionFileId.value = payload.regionFileId))
}

onBeforeUnmount(cancelPlatformDebounce)

// Exposed for component tests to assert loader/save/delete post-conditions
// (dataInfo/externalIds/platformSuggestions/idTypeSuggestions, plus save(),
// addExternalId(), and deleteExternalId() to drive their failure paths
// directly) without reaching into Vuetify child-component internals. No
// behavior change.
defineExpose({
  dataInfo,
  externalIds,
  platformSuggestions,
  idTypeSuggestions,
  save,
  addExternalId,
  deleteExternalId,
  openGeneListEditor,
  onGeneListSaved,
  onGeneListDeleted,
  openRegionFileImport,
  onRegionFileImported
})
</script>
