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
import { formatError } from '../utils/ipc-result'
import { unwrapIpcResult } from '../../../shared/types/errors'
import { notifyPhenotypeChanged } from './phenotypeChanges'
import { asText, createSeenWhileQueued } from './seen-while-queued'
import { requireSeenValue, type SeenComments } from './useCommentDraft'
import type { HpoTermFlags } from '../../../shared/types/hpo-profile'
import { resolveHpoTermFlags } from '../../../shared/utils/hpo-term-flags'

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
 * Write a case's cache entry as a new object: in-place writes keep the entry's identity, so
 * computeds over `getMetadata()` would not re-render. No-op when the case is not cached.
 */
function patchCachedEntry(
  caseId: number,
  patch: (entry: FullCaseMetadata) => Partial<FullCaseMetadata>
): void {
  const entry = metadataCache.value.get(caseId)
  if (!entry) return
  metadataCache.value.set(caseId, { ...entry, ...patch(entry) })
  triggerCacheUpdate()
}

function setCachedHpoTerms(caseId: number, update: (terms: CaseHpoTerm[]) => CaseHpoTerm[]): void {
  patchCachedEntry(caseId, (entry) => ({ hpoTerms: update(entry.hpoTerms) }))
}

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

async function serializeCaseMutation<T>(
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
const hpoStatus = (term: HpoTermFlags | undefined): string | null => {
  if (term === undefined) return null
  const { excluded, key } = resolveHpoTermFlags(term)
  return excluded ? 'excluded' : key ? 'key' : 'present'
}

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
      metadataCache.value.set(caseId, result)
      triggerCacheUpdate()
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
      void serializeCaseMutation(caseId, cacheGeneration, () => readMetadata(caseId))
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

  // Check if loading
  function isLoading(caseId: number): boolean {
    return loadingStates.value.get(caseId) ?? false
  }

  /**
   * Upsert one metadata field, optimistic with rollback to the previous value.
   * Refused when another value is stored than the user has seen: the one on
   * screen or, for a typed field, those of its draft.
   */
  async function upsertMetadataField<K extends MetadataField>(
    caseId: number,
    field: K,
    value: CaseMetadata[K],
    seen?: SeenComments
  ): Promise<void> {
    if (!api) return
    const generation = cacheGeneration
    const shownNow = (): CaseMetadata[K] | null =>
      metadataCache.value.get(caseId)?.metadata?.[field] ?? null
    const run = async (known: SeenComments): Promise<void> => {
      let previous = shownNow()
      const withValue =
        (v: CaseMetadata[K] | null) =>
        (entry: FullCaseMetadata): Partial<FullCaseMetadata> => ({
          metadata: { ...entry.metadata, case_id: caseId, [field]: v } as CaseMetadata
        })
      patchCachedEntry(caseId, withValue(value))

      try {
        const stored = unwrapIpcResult(await api.caseMetadata.get(caseId))
        if (!isCurrentGeneration(generation)) return
        // Shown when this write is called off, or fails.
        previous = stored?.[field] ?? null
        if (previous !== value) {
          requireSeenValue(FIELD_LABELS[field], asText(previous), known)
        }
        const updated = unwrapIpcResult(await api.caseMetadata.upsert(caseId, { [field]: value }))
        if (!isCurrentGeneration(generation)) return
        patchCachedEntry(caseId, () => ({ metadata: updated }))
        if (field === 'sex') notifyPhenotypeChanged(caseId, 'sex')
      } catch (error) {
        if (!isCurrentGeneration(generation)) return
        logService.error(
          `Failed to update ${FIELD_LABELS[field]}: ` + formatError(error),
          'case-metadata'
        )
        patchCachedEntry(caseId, (entry) => (entry.metadata ? withValue(previous)(entry) : {}))
        throw error
      }
    }
    await seenWhileQueued.write(
      `${caseId}:${field}`,
      asText(shownNow()),
      asText(value),
      async (atClick) =>
        void (await serializeCaseMutation(caseId, generation, () => run(seen ?? atClick)))
    )
  }

  const updateStatus = (caseId: number, status: AffectedStatus): Promise<void> =>
    upsertMetadataField(caseId, 'affected_status', status)
  const updateSex = (caseId: number, sex: CaseSex): Promise<void> =>
    upsertMetadataField(caseId, 'sex', sex)
  const updateAge = (caseId: number, age: number | null, seen?: SeenComments): Promise<void> =>
    upsertMetadataField(caseId, 'age', age, seen)
  const updateDob = (caseId: number, date: string | null, seen?: SeenComments): Promise<void> =>
    upsertMetadataField(caseId, 'date_of_birth', date, seen)

  // Set case cohorts with optimistic update. Only what the user added or removed is
  // written: another user may have changed the others.
  async function setCaseCohorts(caseId: number, cohortIds: number[]): Promise<void> {
    if (!api) return
    const generation = cacheGeneration
    // Taken from what the user saw at the click, not from what is shown when the turn comes.
    const shownIds = (metadataCache.value.get(caseId)?.cohorts ?? []).map((c) => c.id)
    const added = cohortIds.filter((id) => !shownIds.includes(id))
    const removed = shownIds.filter((id) => !cohortIds.includes(id))
    await serializeCaseMutation(caseId, generation, async () => {
      const previousCohorts = metadataCache.value.get(caseId)?.cohorts ?? []
      const kept = previousCohorts.filter((c) => ![...added, ...removed].includes(c.id))
      patchCachedEntry(caseId, () => ({
        cohorts: [...kept, ...cohortGroupsCache.value.filter((c) => added.includes(c.id))]
      }))

      try {
        for (const id of added) {
          unwrapIpcResult(await api.caseMetadata.assignCohort(caseId, id))
          if (!isCurrentGeneration(generation)) return
        }
        for (const id of removed) {
          unwrapIpcResult(await api.caseMetadata.removeCohort(caseId, id))
          if (!isCurrentGeneration(generation)) return
        }
      } catch (error) {
        if (!isCurrentGeneration(generation)) return
        logService.error('Failed to set cohorts: ' + formatError(error), 'case-metadata')
        patchCachedEntry(caseId, () => ({ cohorts: previousCohorts }))
        metadataCache.value.delete(caseId)
        await loadMetadata(caseId)
        throw error
      }
    })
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

      patchCachedEntry(caseId, (entry) => ({ cohorts: [...entry.cohorts, newCohort] }))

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
      /** Resolves to the stored term; null: it is gone. */
      send: () => Promise<CaseHpoTerm | null>
    }
  ): Promise<void> {
    const generation = cacheGeneration
    const statusIn = (terms: CaseHpoTerm[] | undefined): string | null =>
      hpoStatus(terms?.find((t) => t.hpo_id === hpoId))
    const run = async (seen: SeenComments): Promise<void> => {
      let previousTerms = metadataCache.value.get(caseId)?.hpoTerms ?? []
      setCachedHpoTerms(caseId, change.update)
      try {
        const stored = unwrapIpcResult(await api!.caseMetadata.getFullMetadata(caseId))
        if (!isCurrentGeneration(generation)) return
        // Shown when this write is called off, or fails.
        previousTerms = stored?.hpoTerms ?? previousTerms
        const status = statusIn(stored?.hpoTerms)
        if (status !== change.status) requireSeenValue('HPO term', status, seen)
        const created = await change.send()
        if (!isCurrentGeneration(generation)) return
        notifyPhenotypeChanged(caseId)
        if (created !== null) {
          setCachedHpoTerms(caseId, (terms) => terms.map((t) => (t.hpo_id === hpoId ? created : t)))
        }
      } catch (error) {
        if (!isCurrentGeneration(generation)) return
        logService.error(
          `Failed to ${change.action} HPO term: ` + formatError(error),
          'case-metadata'
        )
        setCachedHpoTerms(caseId, () => previousTerms)
        throw error
      }
    }
    await seenWhileQueued.write(
      `${caseId}:${hpoId}`,
      statusIn(metadataCache.value.get(caseId)?.hpoTerms),
      change.status,
      async (seen) => void (await serializeCaseMutation(caseId, generation, () => run(seen)))
    )
  }

  /** Assign (upsert) an HPO term with its status flags. */
  async function assignHpoTerm(
    caseId: number,
    hpoId: string,
    hpoLabel: string,
    flags?: HpoTermFlags
  ): Promise<void> {
    if (!api) return
    const shown = metadataCache.value.get(caseId)?.hpoTerms.find((t) => t.hpo_id === hpoId)
    await changeHpoTerm(caseId, hpoId, {
      action: 'assign',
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
      send: async () =>
        unwrapIpcResult(await api.caseMetadata.assignHpoTerm(caseId, hpoId, hpoLabel, flags))
    })
  }

  async function removeHpoTerm(caseId: number, hpoId: string): Promise<void> {
    if (!api) return
    await changeHpoTerm(caseId, hpoId, {
      action: 'remove',
      status: null,
      update: (terms) => terms.filter((t) => t.hpo_id !== hpoId),
      send: async () => {
        unwrapIpcResult(await api.caseMetadata.removeHpoTerm(caseId, hpoId))
        return null
      }
    })
  }

  // Clear all caches (call on database switch)
  function clearCache(): void {
    cacheGeneration += 1
    latestReads.clear()
    outdatedCases.clear()
    caseMutationQueues.clear()
    seenWhileQueued.clear()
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
