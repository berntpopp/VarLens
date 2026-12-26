/**
 * Composable for case metadata state management
 *
 * Provides reactive metadata state per case with IPC-backed persistence.
 * Used by CaseList, CaseMetadataCard for status, cohort, and HPO display/editing.
 */

import { onScopeDispose, ref, shallowRef, triggerRef, watch } from 'vue'
import { logService } from '../services/LogService'
import { useApiService } from './useApiService'
import { LruMap } from '../../../shared/utils/lru-map'
import {
  mdiAccountAlert,
  mdiAccountCheck,
  mdiGenderFemale,
  mdiGenderMale,
  mdiGenderNonBinary,
  mdiHelpCircleOutline
} from '@mdi/js'
import type {
  CaseMetadata,
  CohortGroup,
  CaseHpoTerm,
  AffectedStatus,
  CaseSex,
  FullCaseMetadata
} from '../../../shared/types/api'
import { trackSave } from '../stores/saves-under-way'
import { formatError } from '../utils/ipc-result'
import type { ExpectedValues } from '../../../shared/types/expected-values'
import { unwrapIpcResult, type IpcResult } from '../../../shared/types/errors'
import { createOptimisticEntries } from './optimistic-entries'
import { notifyPhenotypeChanged } from './phenotypeChanges'
import { asText, createSeenWhileQueued } from './seen-while-queued'
import { notSaved, unwrapSaved } from './refused-saves'
import { expectedOf, type SeenComments } from './useCommentDraft'
import type { HpoTermFlags } from '../../../shared/types/hpo-profile'
import { hpoTermStatus, resolveHpoTermFlags } from '../../../shared/utils/hpo-term-flags'

/** Maximum cached case metadata entries — evicts oldest on overflow */
const MAX_METADATA_CACHE_SIZE = 200

// Cache full metadata by caseId — shallowRef avoids deep reactivity overhead
// on the Map's values (FullCaseMetadata objects are never observed individually)
const metadataCache = shallowRef<LruMap<number, FullCaseMetadata>>(
  new LruMap(MAX_METADATA_CACHE_SIZE)
)

// Loading states per case — shallowRef since we trigger manually
const loadingStates = shallowRef<Map<number, boolean>>(new Map())

/** How many places on screen show a case's metadata. */
const shownCases = new Map<number, number>()
/** Changed elsewhere since they were read: read again when next asked for. */
const outdatedCases = new Set<number>()
/** The latest read of each case on its way; what an older one brings is dropped. */
const latestReads = new Map<number, symbol>()

/**
 * Notify Vue that metadataCache changed (batched via microtask).
 * Multiple synchronous mutations within one tick coalesce into a single
 * triggerRef — this is intentional for optimistic updates where a mutation
 * and its revert may both run before the next render cycle.
 */
let _pendingTrigger = false
/**
 * Every write of an entry goes through here, as a new object: in-place writes keep the
 * entry's identity, so computeds over `getMetadata()` would not re-render.
 */
const entries = createOptimisticEntries<FullCaseMetadata>({
  get: (caseId) => metadataCache.value.get(caseId),
  set: (caseId, entry) => {
    metadataCache.value.set(caseId, entry)
    triggerCacheUpdate()
  }
})

function triggerCacheUpdate(): void {
  if (!_pendingTrigger) {
    _pendingTrigger = true
    Promise.resolve().then(() => {
      triggerRef(metadataCache)
      _pendingTrigger = false
    })
  }
}

// Global cohort groups list
const cohortGroupsCache = ref<CohortGroup[]>([])

const caseMutationQueues = new Map<number, Promise<unknown>>()
const STALE_MUTATION = Symbol('stale-case-metadata-mutation')
let cacheGeneration = 0

function isCurrentGeneration(generation: number): boolean {
  return generation === cacheGeneration
}

const serializeCaseMutation = <T>(
  caseId: number,
  generation: number,
  mutation: () => Promise<T>
): Promise<T | typeof STALE_MUTATION> => trackSave(inCaseQueue(caseId, generation, mutation))

/** After the mutations and reads of the case that came before. */
async function inCaseQueue<T>(
  caseId: number,
  generation: number,
  mutation: () => Promise<T>
): Promise<T | typeof STALE_MUTATION> {
  const previous = caseMutationQueues.get(caseId) ?? Promise.resolve()
  const result: Promise<T | typeof STALE_MUTATION> = previous
    .catch(() => undefined)
    .then<T | typeof STALE_MUTATION>(() =>
      isCurrentGeneration(generation) ? mutation() : STALE_MUTATION
    )
  caseMutationQueues.set(caseId, result)
  try {
    return await result
  } finally {
    if (caseMutationQueues.get(caseId) === result) caseMutationQueues.delete(caseId)
  }
}

const FIELD_LABELS = {
  affected_status: 'status',
  sex: 'sex',
  age: 'age',
  date_of_birth: 'date of birth'
} as const
type MetadataField = keyof typeof FIELD_LABELS

const seenWhileQueued = createSeenWhileQueued()

/** An HPO term's status as text; null: the case does not have the term. */
const hpoStatus = (term: HpoTermFlags | undefined): string | null =>
  term === undefined ? null : hpoTermStatus(resolveHpoTermFlags(term))

export function useCaseMetadata() {
  const { api } = useApiService()

  // Load full metadata for a case (metadata + cohorts + HPO terms)
  async function loadMetadata(caseId: number): Promise<void> {
    // Skip if already cached or loading
    if (metadataCache.value.has(caseId) && !outdatedCases.has(caseId)) return
    if (!latestReads.has(caseId)) await readMetadata(caseId)
  }

  async function readMetadata(caseId: number): Promise<void> {
    if (!api) return
    const read = Symbol('case-metadata-read')
    latestReads.set(caseId, read)
    // False once a newer read began, the case was deleted or another database was opened.
    const isLatest = (): boolean => latestReads.get(caseId) === read

    // What is shown stays, also what is being typed there, while it is read again.
    loadingStates.value.set(caseId, !metadataCache.value.has(caseId))
    triggerRef(loadingStates)
    outdatedCases.delete(caseId)
    try {
      const result = unwrapIpcResult(await api.caseMetadata.getFullMetadata(caseId))
      if (!isLatest()) return
      entries.setStored(caseId, result)
    } catch (error) {
      if (!isLatest()) return
      outdatedCases.add(caseId)
      logService.error('Failed to load case metadata: ' + formatError(error), 'case-metadata')
    } finally {
      if (isLatest()) {
        latestReads.delete(caseId)
        loadingStates.value.set(caseId, false)
        triggerRef(loadingStates)
      }
    }
  }

  /** For what shows a case's metadata: loads it, and follows changes made elsewhere. */
  function showMetadata(shownId: () => number | null | undefined): void {
    let release = (): void => {}
    watch(
      shownId,
      (caseId) => {
        release()
        release = (): void => {}
        if (caseId === null || caseId === undefined || caseId === 0) return
        shownCases.set(caseId, (shownCases.get(caseId) ?? 0) + 1)
        release = (): void => {
          const others = (shownCases.get(caseId) ?? 1) - 1
          if (others > 0) shownCases.set(caseId, others)
          else shownCases.delete(caseId)
        }
        void loadMetadata(caseId)
      },
      { immediate: true }
    )
    onScopeDispose(() => release())
  }

  /**
   * The metadata of a case (null: of any) was changed elsewhere. What is on
   * screen is read again, after this tab's own writes; the rest is forgotten.
   */
  function readChangedMetadata(changedId: number | null): void {
    const known = new Set([...metadataCache.value.keys(), ...latestReads.keys()])
    for (const caseId of changedId === null ? known : [changedId]) {
      if (!shownCases.has(caseId)) {
        invalidateCase(caseId)
        continue
      }
      outdatedCases.add(caseId)
      void inCaseQueue(caseId, cacheGeneration, () => readMetadata(caseId))
    }
  }

  // Load global cohort groups list
  async function loadCohortGroups(): Promise<void> {
    if (!api) return
    const generation = cacheGeneration
    try {
      const cohorts = unwrapIpcResult(await api.caseMetadata.listCohorts())
      if (!isCurrentGeneration(generation)) return
      cohortGroupsCache.value = cohorts
    } catch (error) {
      if (!isCurrentGeneration(generation)) return
      logService.error('Failed to load cohort groups: ' + formatError(error), 'case-metadata')
    }
  }

  // Get metadata from cache (LruMap.get() promotes to most-recently-used automatically)
  function getMetadata(caseId: number): FullCaseMetadata | undefined {
    return metadataCache.value.get(caseId)
  }

  /** At a click or a menu's opening: what the user can have read, without what others just changed. */
  const readableMetadata = (caseId: number): FullCaseMetadata | undefined => entries.read(caseId)

  // Check if loading
  function isLoading(caseId: number): boolean {
    return loadingStates.value.get(caseId) ?? false
  }

  /**
   * Upsert one metadata field, optimistic with rollback to the previous value.
   * Refused when another value is stored than the user has seen: the one on
   * screen (`shown`: when the menu opened) or, for a typed field, those of its draft.
   */
  async function upsertMetadataField<K extends MetadataField>(
    caseId: number,
    field: K,
    value: CaseMetadata[K],
    { seen, shown }: { seen?: SeenComments; shown?: CaseMetadata[K] | null } = {}
  ): Promise<void> {
    if (!api) return
    const generation = cacheGeneration
    const shownNow = readableMetadata(caseId)?.metadata?.[field] ?? null
    const run = async (known: SeenComments): Promise<void> => {
      try {
        const updated = await unwrapSaved(
          await api.caseMetadata.upsert(caseId, { [field]: value }, { [field]: expectedOf(known) }),
          notSaved(FIELD_LABELS[field]),
          () => isCurrentGeneration(generation) && readMetadata(caseId)
        )
        if (!isCurrentGeneration(generation)) return
        entries.patchStored(
          caseId,
          () => ({ metadata: updated }),
          ({ metadata }) => ({ metadata: { ...(metadata ?? updated), [field]: updated[field] } })
        )
        if (field === 'sex') notifyPhenotypeChanged(caseId, 'sex')
      } catch (error) {
        if (!isCurrentGeneration(generation)) return
        logService.error(
          `Failed to update ${FIELD_LABELS[field]}: ` + formatError(error),
          'case-metadata'
        )
        throw error
      }
    }
    const lift = entries.lay(caseId, ({ metadata }) => ({
      metadata: { ...metadata, case_id: caseId, [field]: value } as CaseMetadata
    }))
    await seenWhileQueued
      .write(
        `${caseId}:${field}`,
        asText(shown === undefined ? shownNow : shown),
        asText(value),
        async (atClick) =>
          void (await serializeCaseMutation(caseId, generation, () => run(seen ?? atClick)))
      )
      .finally(lift)
  }

  // `shown`: what the menu showed when it opened (null: nothing stored); left out: what is shown now.
  const updateStatus = (
    caseId: number,
    status: AffectedStatus,
    shown?: AffectedStatus | null
  ): Promise<void> => upsertMetadataField(caseId, 'affected_status', status, { shown })
  const updateSex = (caseId: number, sex: CaseSex, shown?: CaseSex | null): Promise<void> =>
    upsertMetadataField(caseId, 'sex', sex, { shown })
  const updateAge = (caseId: number, age: number | null, seen?: SeenComments): Promise<void> =>
    upsertMetadataField(caseId, 'age', age, { seen })
  const updateDob = (caseId: number, date: string | null, seen?: SeenComments): Promise<void> =>
    upsertMetadataField(caseId, 'date_of_birth', date, { seen })

  // Set case cohorts with optimistic update. Only what the user added or removed is
  // written: another user may have changed the others.
  async function setCaseCohorts(caseId: number, cohortIds: number[]): Promise<void> {
    if (!api) return
    const generation = cacheGeneration
    // Taken from what the user saw at the click, not from what is shown when the turn comes.
    const shownIds = (metadataCache.value.get(caseId)?.cohorts ?? []).map((c) => c.id)
    const added = cohortIds.filter((id) => !shownIds.includes(id))
    const removed = shownIds.filter((id) => !cohortIds.includes(id))
    const change = ({ cohorts }: FullCaseMetadata): Partial<FullCaseMetadata> => ({
      cohorts: [
        ...cohorts.filter((c) => ![...added, ...removed].includes(c.id)),
        ...cohortGroupsCache.value.filter((c) => added.includes(c.id))
      ]
    })
    const lift = entries.lay(caseId, change)
    await serializeCaseMutation(caseId, generation, async () => {
      try {
        for (const id of added) {
          unwrapIpcResult(await api.caseMetadata.assignCohort(caseId, id))
          if (!isCurrentGeneration(generation)) return
        }
        for (const id of removed) {
          unwrapIpcResult(await api.caseMetadata.removeCohort(caseId, id))
          if (!isCurrentGeneration(generation)) return
        }
        entries.patchStored(caseId, change)
      } catch (error) {
        if (!isCurrentGeneration(generation)) return
        logService.error('Failed to set cohorts: ' + formatError(error), 'case-metadata')
        await readMetadata(caseId) // some of them may be stored
        throw error
      }
    }).finally(lift)
  }

  // Create new cohort and assign to case
  async function createAndAssignCohort(caseId: number, name: string): Promise<CohortGroup | null> {
    if (!api) return null
    const generation = cacheGeneration
    const result = await serializeCaseMutation(caseId, generation, async () => {
      const newCohort = unwrapIpcResult(await api.caseMetadata.createCohort(name))
      if (!isCurrentGeneration(generation)) return null
      cohortGroupsCache.value.push(newCohort)
      unwrapIpcResult(await api.caseMetadata.assignCohort(caseId, newCohort.id))
      if (!isCurrentGeneration(generation)) return null

      entries.patchStored(caseId, (entry) => ({ cohorts: [...entry.cohorts, newCohort] }))

      return newCohort
    })
    return result === STALE_MUTATION ? null : result
  }

  // Get or create cohort by name
  async function getOrCreateCohort(name: string): Promise<CohortGroup | null> {
    if (!api) return null
    const generation = cacheGeneration
    // Check if exists in cache
    const existing = cohortGroupsCache.value.find((c) => c.name === name)
    if (existing) {
      return existing
    }

    // Create new cohort
    const newCohort = unwrapIpcResult(await api.caseMetadata.createCohort(name))
    if (!isCurrentGeneration(generation)) return null

    // Add to cache
    cohortGroupsCache.value.push(newCohort)

    return newCohort
  }

  /**
   * Change one HPO term, optimistic with rollback. Refused when the term is
   * stored with another status than the user has seen.
   */
  async function changeHpoTerm(
    caseId: number,
    hpoId: string,
    change: {
      action: 'assign' | 'remove'
      /** Afterwards; null: the case does not have the term. */
      status: string | null
      update: (terms: CaseHpoTerm[]) => CaseHpoTerm[]
      /** Answers with the stored term, or nothing when it is gone. */
      send: (expected: ExpectedValues) => Promise<IpcResult<CaseHpoTerm | void>>
      /** The term as its menu showed it when it opened; left out: as it is shown now. */
      shown?: HpoTermFlags
    }
  ): Promise<void> {
    const generation = cacheGeneration
    const run = async (seen: SeenComments): Promise<void> => {
      try {
        const created = await unwrapSaved(
          await change.send({ status: expectedOf(seen) }),
          notSaved('HPO term'),
          () => isCurrentGeneration(generation) && readMetadata(caseId)
        )
        if (!isCurrentGeneration(generation)) return
        notifyPhenotypeChanged(caseId)
        entries.patchStored(caseId, ({ hpoTerms }) => ({
          hpoTerms: change.update(hpoTerms).map((t) => (t.hpo_id === hpoId ? (created ?? t) : t))
        }))
      } catch (error) {
        if (!isCurrentGeneration(generation)) return
        logService.error(
          `Failed to ${change.action} HPO term: ` + formatError(error),
          'case-metadata'
        )
        throw error
      }
    }
    const shown = hpoStatus(
      change.shown ?? readableMetadata(caseId)?.hpoTerms.find((term) => term.hpo_id === hpoId)
    )
    const lift = entries.lay(caseId, ({ hpoTerms }) => ({ hpoTerms: change.update(hpoTerms) }))
    await seenWhileQueued
      .write(
        `${caseId}:${hpoId}`,
        shown,
        change.status,
        async (seen) => void (await serializeCaseMutation(caseId, generation, () => run(seen)))
      )
      .finally(lift)
  }

  /** Assign (upsert) an HPO term with its status flags. */
  async function assignHpoTerm(
    caseId: number,
    hpoId: string,
    hpoLabel: string,
    flags?: HpoTermFlags,
    shownBefore?: HpoTermFlags
  ): Promise<void> {
    if (!api) return
    const shown = metadataCache.value.get(caseId)?.hpoTerms.find((t) => t.hpo_id === hpoId)
    await changeHpoTerm(caseId, hpoId, {
      action: 'assign',
      shown: shownBefore,
      status: hpoStatus(flags ?? shown ?? {}),
      update: (terms) => {
        const existing = terms.find((t) => t.hpo_id === hpoId)
        // Flags set the whole status (excluded wins over key); without flags a term keeps its own.
        const optimistic: CaseHpoTerm = {
          id: 0,
          case_id: caseId,
          created_at: Date.now(),
          excluded: false,
          key: false,
          ...existing,
          hpo_id: hpoId,
          hpo_label: hpoLabel,
          ...(flags ? resolveHpoTermFlags(flags) : {})
        }
        // New terms go where the server lists them (ORDER BY hpo_id on SQLite and Postgres).
        return existing
          ? terms.map((t) => (t.hpo_id === hpoId ? optimistic : t))
          : [...terms, optimistic].sort((x, y) => (x.hpo_id < y.hpo_id ? -1 : 1))
      },
      send: (expected) => api.caseMetadata.assignHpoTerm(caseId, hpoId, hpoLabel, flags, expected)
    })
  }

  async function removeHpoTerm(caseId: number, hpoId: string, shown?: HpoTermFlags): Promise<void> {
    if (!api) return
    await changeHpoTerm(caseId, hpoId, {
      action: 'remove',
      shown,
      status: null,
      update: (terms) => terms.filter((t) => t.hpo_id !== hpoId),
      send: (expected) => api.caseMetadata.removeHpoTerm(caseId, hpoId, expected)
    })
  }

  // Clear all caches (call on database switch)
  function clearCache(): void {
    cacheGeneration += 1
    latestReads.clear()
    outdatedCases.clear()
    caseMutationQueues.clear()
    seenWhileQueued.clear()
    entries.clear()
    metadataCache.value.clear()
    triggerRef(metadataCache)
    loadingStates.value.clear()
    triggerRef(loadingStates)
    cohortGroupsCache.value = []
  }

  // Evict one case's metadata — call when a case is deleted. Comments and
  // metrics live in the query cache and follow `invalidateServerData`.
  function invalidateCase(caseId: number): void {
    latestReads.delete(caseId)
    outdatedCases.delete(caseId)
    entries.forget(caseId)
    metadataCache.value.delete(caseId)
    triggerCacheUpdate()
    loadingStates.value.delete(caseId)
    triggerRef(loadingStates)
  }

  // Evict every case but keep the cohort groups — call when all cases are
  // deleted.
  function invalidateAllCases(): void {
    latestReads.clear()
    outdatedCases.clear()
    entries.clear()
    metadataCache.value.clear()
    triggerRef(metadataCache)
    loadingStates.value.clear()
    triggerRef(loadingStates)
  }

  return {
    loadMetadata,
    showMetadata,
    readChangedMetadata,
    loadCohortGroups,
    getMetadata,
    readableMetadata,
    isLoading,
    updateStatus,
    updateSex,
    updateAge,
    updateDob,
    setCaseCohorts,
    createAndAssignCohort,
    getOrCreateCohort,
    assignHpoTerm,
    removeHpoTerm,
    clearCache,
    invalidateCase,
    invalidateAllCases,
    // Expose cache refs for direct access (reactive)
    cohortGroupsCache,
    metadataCache
  }
}

// Status display constants
export const STATUS_ICONS: Record<AffectedStatus, string> = {
  affected: mdiAccountAlert,
  unaffected: mdiAccountCheck,
  unknown: mdiHelpCircleOutline
}

export const STATUS_COLORS: Record<AffectedStatus, string> = {
  affected: 'error',
  unaffected: 'success',
  unknown: 'grey-darken-1'
}

// Sex display constants
export const SEX_ICONS: Record<CaseSex, string> = {
  male: mdiGenderMale,
  female: mdiGenderFemale,
  other: mdiGenderNonBinary,
  unknown: mdiHelpCircleOutline
}

export const SEX_COLORS: Record<CaseSex, string> = {
  male: 'blue',
  female: 'pink',
  other: 'purple',
  unknown: 'grey-darken-1'
}

// Cohort color function (deterministic hash-based)
export function getCohortColor(name: string): string {
  const colors = [
    'primary',
    'secondary',
    'success',
    'info',
    'warning',
    'purple',
    'pink',
    'indigo',
    'teal',
    'cyan'
  ]
  let hash = 0
  for (let i = 0; i < name.length; i++) {
    hash = name.charCodeAt(i) + ((hash << 5) - hash)
  }
  return colors[Math.abs(hash) % colors.length]
}
