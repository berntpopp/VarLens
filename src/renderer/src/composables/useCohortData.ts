/**
 * Composable for cohort variant data loading with pagination
 *
 * Extracts data loading logic from CohortTable.vue (lines 982-1048, 964-980)
 * into a reusable composable with explicit return types.
 *
 * Provides:
 * - Page queries with keyset cursors (the table's pager owns rows and loading state)
 * - Summary staleness tracking via IPC listener
 * - Reset method for database context changes
 *
 * SOL-02: Centralized cohort data management for CohortTable.vue.
 */

import { ref, inject, watch, onScopeDispose } from 'vue'
import type { Ref, InjectionKey } from 'vue'
import { watchSummaryFreshness } from './useSummaryFreshness'
import type { CohortCaseFilterParams, CohortVariant } from '../../../shared/types/cohort'
import type { ColumnFilterMeta } from '../../../shared/types/column-filters'
import type { ColumnFiltersParam } from '../../../shared/types/column-filters'
import type { AvailableBuild } from '../../../shared/types/database'
import { panelRevisionKey } from './usePanelRevision'
import { useApiService } from './useApiService'
import { stripVueProxies } from '../utils/stripVueProxies'
import { logService } from '../services/LogService'
import { formatError } from '../utils/ipc-result'
import { isIpcError, unwrapIpcResult } from '../../../shared/types/errors'

/**
 * Query parameters for cohort variant fetching
 */
export interface CohortQueryParams extends CohortCaseFilterParams {
  /** Number of items per page */
  limit: number
  /** Offset for pagination: (page - 1) * limit */
  offset?: number
  /** Column to sort by */
  sort_by?: string
  /** Sort direction */
  sort_order: 'asc' | 'desc'
  /** Search term (gene symbol, chr:pos) */
  search_term?: string
  /** Gene symbol exact match */
  gene_symbol?: string
  /** Impact levels to include (HIGH, MODERATE, LOW) */
  consequences?: string[]
  /** Functional consequence types to include */
  funcs?: string[]
  /** ClinVar classifications to include */
  clinvars?: string[]
  /** Maximum gnomAD allele frequency */
  gnomad_af_max?: number
  /** Minimum CADD phred score */
  cadd_min?: number
  /** Maximum internal allele frequency (cohort_frequency) */
  max_internal_af?: number
  /** Minimum carrier count */
  carrier_count_min?: number
  carrier_count_max?: number
  /** Show only unreviewed hot variants */
  unreviewed_hot?: boolean
  /** Per-column typed filters from table header inputs */
  column_filters?: ColumnFiltersParam
  /** Active panel IDs for region-based filtering */
  active_panel_ids?: number[]
  /** Padding in base pairs for panel interval computation */
  panel_padding_bp?: number
  /** Genome build to scope the cohort summary to (e.g. GRCh38, GRCh37) */
  genome_build?: string
  /** Variant type to scope the cohort summary to (snv, sv, cnv, str) */
  variant_type?: string
  /** Whether the COUNT(*) query is needed; set to false to skip (used by pagination count cache) */
  _count_needed?: boolean
}

/** The filters on what one carrier has. Listed whole: a new one must be sent, or it is a type error. */
const CASE_FILTER_KEYS = Object.keys({
  tag_ids: true,
  starred_only: true,
  has_comment: true,
  acmg_classifications: true,
  annotation_scope: true,
  inheritance_modes: true,
  analysis_group_id: true,
  consider_phasing: true,
  de_novo_min_gq: true,
  de_novo_min_dp: true,
  de_novo_min_ab: true,
  de_novo_max_parent_ab: true
} satisfies Record<keyof CohortCaseFilterParams, true>) as Array<keyof CohortCaseFilterParams>

/** Raw result from cohort variant query (before state update) */
export interface CohortQueryResult {
  data: CohortVariant[]
  total_count: number
  /** See CohortPaginatedResult. */
  counted?: true
}

export interface UseCohortDataReturn {
  /** Whether the cohort summary is stale (being rebuilt) */
  summaryStale: Ref<boolean>
  /** Current rebuild phase key (e.g. 'variant_summary'). Null when not rebuilding. */
  rebuildPhase: Ref<string | null>
  /** 1-based phase index within the rebuild sequence. Null when not rebuilding. */
  rebuildPhaseIndex: Ref<number | null>
  /** Total phase count for the current rebuild. Null when not rebuilding. */
  rebuildPhaseTotal: Ref<number | null>
  /** Human-readable label for the current phase (e.g. "Rebuilding variant summary"). Null when not rebuilding. */
  rebuildPhaseLabel: Ref<string | null>
  /** Per-column metadata for filter UI auto-detection */
  columnMeta: Ref<ColumnFilterMeta[]>
  /** Current genome build scope (seeded from available builds on first load) */
  genomeBuild: Ref<string>
  /** Current variant type scope (snv/sv/cnv/str) */
  selectedVariantType: Ref<string>
  /** All genome builds present in the database with per-build case counts */
  availableBuilds: Ref<AvailableBuild[]>
  /** Fetch the list of genome builds and seed genomeBuild to the most common */
  loadAvailableBuilds: () => Promise<void>
  /** Build IPC-safe params from query parameters */
  buildIpcParams: (params: CohortQueryParams) => Record<string, unknown>
  /** Query one page (keyset cursor aware) without touching reactive state */
  queryPage: (params: CohortQueryParams) => Promise<CohortQueryResult>
  /** Drop the keyset cursors: the data changed since the pages that returned them */
  dropPageCursors: () => void
  /** Fetch column metadata for filter auto-detection */
  fetchColumnMeta: () => Promise<void>
  /** Reset all state (for database context changes) */
  /** `keepScope` keeps the genome build and the variant type (same database). */
  reset: (options?: { keepScope?: boolean }) => void
  /** Clean up IPC listeners (call on component unmount) */
  cleanupListeners: () => void
  /** Whether the composable is active (inside <keep-alive>) */
  isActive: Ref<boolean>
  /** Activate: re-register listeners (call from onActivated) */
  activate: () => void
  /** Deactivate: unregister listeners (call from onDeactivated) */
  deactivate: () => void
}

/**
 * Injection key for sharing a single cohort data instance between
 * CohortView (which provides the genome build / variant type selectors)
 * and CohortTable (which reads those refs when building query params).
 *
 * Parents call `provide(CohortDataKey, useCohortData())`; children call
 * `useCohortData()` which transparently injects the parent instance if one
 * was provided, falling back to a fresh instance for standalone use.
 */
export const CohortDataKey: InjectionKey<UseCohortDataReturn> = Symbol('cohortData')

export function useCohortData(): UseCohortDataReturn {
  // Prefer an instance provided higher in the tree (e.g. CohortView) so
  // selector state in the view and the table query code share the same refs.
  const provided = inject(CohortDataKey, null)
  if (provided) return provided

  const { api } = useApiService()

  // State refs
  const summaryStale = ref(false)
  // Phase progress state — populated when the main-side worker emits
  // progress events between SQL statements. When a rebuild completes these
  // snap back to null.
  const rebuildPhase = ref<string | null>(null)
  const rebuildPhaseIndex = ref<number | null>(null)
  const rebuildPhaseTotal = ref<number | null>(null)
  const rebuildPhaseLabel = ref<string | null>(null)
  const columnMeta = ref<ColumnFilterMeta[]>([])

  // Genome build / variant type scope (Phase 3 multi-variant-type).
  // genomeBuild is seeded by loadAvailableBuilds() to the most-common build;
  // selectedVariantType defaults to SNV/indel which matches the existing flow.
  const genomeBuild = ref<string>('GRCh38')
  const selectedVariantType = ref<string>('snv')
  const availableBuilds = ref<AvailableBuild[]>([])

  // Activation state for <keep-alive> gating
  const isActive = ref(true)

  // Listen for summary rebuild events and initialize staleness state
  let cleanupSummaryListener: (() => void) | null = null

  function registerSummaryListener(): void {
    if (!api || cleanupSummaryListener) return
    const cohortApi = api.cohort
    cleanupSummaryListener = cohortApi.onSummaryRebuilt(
      (status: {
        is_stale: boolean
        phase?: string
        phase_index?: number
        phase_total?: number
        label?: string
      }) => {
        summaryStale.value = status.is_stale
        // Phase progress is optional — if the payload carries phase fields
        // update them; if not (start/end events), clear them when the
        // rebuild finishes.
        if (status.phase !== undefined) {
          rebuildPhase.value = status.phase
          rebuildPhaseIndex.value = status.phase_index ?? null
          rebuildPhaseTotal.value = status.phase_total ?? null
          rebuildPhaseLabel.value = status.label ?? null
        } else if (status.is_stale === false) {
          // Rebuild finished — reset phase state.
          rebuildPhase.value = null
          rebuildPhaseIndex.value = null
          rebuildPhaseTotal.value = null
          rebuildPhaseLabel.value = null
        }
      }
    )
  }

  function unregisterSummaryListener(): void {
    if (cleanupSummaryListener) {
      cleanupSummaryListener()
      cleanupSummaryListener = null
    }
  }

  // Register on init
  registerSummaryListener()

  // Monotonic epoch incremented on reset() so stale in-flight requests from a
  // previous database cannot write cursors, builds, status, or column meta.
  let resetEpoch = 0
  let buildsSeq = 0
  let columnMetaSeq = 0

  // Read staleness from the current status: on init (catches in-progress
  // rebuilds) and on activation (a rebuild may have ended, unheard, meanwhile).
  function readSummaryStatus(): void {
    if (!api) return
    const epoch = resetEpoch
    const cohortApi = api.cohort
    cohortApi
      .getSummaryStatus()
      .then((statusResult) => {
        if (epoch !== resetEpoch) return
        const status = unwrapIpcResult(statusResult)
        summaryStale.value = status.is_stale
        // Unchanged `true` does not fire the watcher below; restart the poll here.
        if (status.is_stale) freshness?.markStale()
      })
      .catch((e: unknown) => {
        if (epoch !== resetEpoch) return
        logService.warn('Failed to get cohort summary status: ' + formatError(e), 'cohort')
      })
  }
  readSummaryStatus()

  // PostgreSQL rebuilds in the background without an event: ask while stale.
  const freshness = api
    ? watchSummaryFreshness({ cohortApi: api.cohort, onFresh: () => undefined })
    : null
  watch(summaryStale, (stale) => {
    if (stale) freshness?.markStale()
  })
  if (freshness !== null) {
    watch(freshness.stale, (stale) => {
      if (!stale) summaryStale.value = false
    })
  }

  function activate(): void {
    isActive.value = true
    registerSummaryListener()
    readSummaryStatus()
  }

  function deactivate(): void {
    isActive.value = false
    unregisterSummaryListener()
    freshness?.stop()
  }

  const cleanupListeners = (): void => {
    unregisterSummaryListener()
    freshness?.stop()
  }
  onScopeDispose(() => cleanupListeners())

  /**
   * Build IPC-safe params from query parameters.
   * Filters out undefined values and strips Vue reactive proxies.
   */
  const buildIpcParams = (params: CohortQueryParams): Record<string, unknown> => {
    const ipcParams: Record<string, unknown> = {
      limit: params.limit,
      sort_order: params.sort_order
    }

    if (params.offset !== undefined && params.offset > 0) {
      ipcParams.offset = params.offset
    }
    if (params.sort_by !== undefined && params.sort_by !== '') {
      ipcParams.sort_by = params.sort_by
    }
    if (params.search_term !== undefined && params.search_term !== '') {
      ipcParams.search_term = params.search_term
    }
    if (params.gene_symbol !== undefined && params.gene_symbol !== '') {
      ipcParams.gene_symbol = params.gene_symbol
    }
    if (params.consequences !== undefined && params.consequences.length > 0) {
      ipcParams.consequences = [...params.consequences]
    }
    if (params.funcs !== undefined && params.funcs.length > 0) {
      ipcParams.funcs = [...params.funcs]
    }
    if (params.clinvars !== undefined && params.clinvars.length > 0) {
      ipcParams.clinvars = [...params.clinvars]
    }
    if (params.gnomad_af_max !== undefined) {
      ipcParams.gnomad_af_max = params.gnomad_af_max
    }
    if (params.cadd_min !== undefined) {
      ipcParams.cadd_min = params.cadd_min
    }
    if (params.max_internal_af !== undefined) {
      ipcParams.max_internal_af = params.max_internal_af
    }
    if (params.carrier_count_min !== undefined) {
      ipcParams.carrier_count_min = params.carrier_count_min
    }
    if (params.carrier_count_max !== undefined) {
      ipcParams.carrier_count_max = params.carrier_count_max
    }
    for (const key of CASE_FILTER_KEYS) {
      const value = params[key]
      if (value === undefined || value === false) continue
      if (Array.isArray(value) && value.length === 0) continue
      ipcParams[key] = stripVueProxies(value)
    }
    if (params.unreviewed_hot === true) {
      ipcParams.unreviewed_hot = true
    }
    if (params.column_filters !== undefined) {
      // Deep-clone to strip Vue reactive proxies for IPC serialization
      ipcParams.column_filters = stripVueProxies(params.column_filters)
    }
    if (params.active_panel_ids !== undefined && params.active_panel_ids.length > 0) {
      ipcParams.active_panel_ids = [...params.active_panel_ids]
      if (params.panel_padding_bp !== undefined) {
        ipcParams.panel_padding_bp = params.panel_padding_bp
      }
    }
    // Prefer explicit params over the composable-level selector state so
    // callers that already know the build/type (e.g. ad-hoc queries) still win.
    const effectiveBuild = params.genome_build ?? genomeBuild.value
    if (effectiveBuild !== undefined && effectiveBuild !== '') {
      ipcParams.genome_build = effectiveBuild
    }
    const effectiveVariantType = params.variant_type ?? selectedVariantType.value
    if (effectiveVariantType !== undefined && effectiveVariantType !== '') {
      ipcParams.variant_type = effectiveVariantType
    }
    if (params._count_needed !== undefined) {
      ipcParams._count_needed = params._count_needed
    }

    return ipcParams
  }

  /**
   * Load the list of distinct genome builds from cases and seed genomeBuild
   * to the most-common build on first load. Subsequent calls refresh the
   * list without overwriting the user's current selection.
   */
  const loadAvailableBuilds = async (): Promise<void> => {
    if (!api) return
    const epoch = resetEpoch
    const seq = ++buildsSeq
    try {
      const result = unwrapIpcResult(await api.cases.availableBuilds())
      if (epoch !== resetEpoch || seq !== buildsSeq) return
      availableBuilds.value = result ?? []
      // Only auto-seed on first load (when the user hasn't picked a build yet)
      if (
        availableBuilds.value.length > 0 &&
        !availableBuilds.value.some((b) => b.build === genomeBuild.value)
      ) {
        genomeBuild.value = availableBuilds.value[0].build
      }
    } catch (err) {
      if (epoch !== resetEpoch || seq !== buildsSeq) return
      logService.error(
        'Failed to load available builds: ' +
          (err instanceof Error
            ? err.message
            : isIpcError(err)
              ? (err.userMessage ?? err.message)
              : String(err)),
        'cohort'
      )
    }
  }

  // Keyset cursors by query scope + offset: the cursor a page returned is the
  // way into the page that directly follows it.
  const pageCursors = new Map<string, string>()
  const MAX_PAGE_CURSORS = 64
  // Bumped when the cursors are dropped: a request sent before that does not add one.
  let cursorGeneration = 0
  const dropPageCursors = (): void => {
    cursorGeneration++
    pageCursors.clear()
  }

  /**
   * Query one page, keyset-paged where the backend supports it (default
   * carrier-count sort): the cursor the previous page returned for this
   * offset + query scope is sent along, and the cursor this page returns is
   * kept for the next one. Touches no reactive state, so any pager (the
   * table's offset pagination and its prefetch) can use it.
   * A stale or unsupported cursor is ignored by the backend (OFFSET fallback).
   */
  const queryPage = async (params: CohortQueryParams): Promise<CohortQueryResult> => {
    if (!api) return { data: [], total_count: 0 }

    const generation = cursorGeneration
    const ipcParams = buildIpcParams(params)
    const offset = params.offset ?? 0
    // `_count_needed` is a per-request hint, not part of the query scope: a
    // caller that only counts on page 1 must still hit the page-2 cursor.
    const cursorScope = JSON.stringify({
      ...ipcParams,
      offset: undefined,
      _count_needed: undefined,
      panelRevision: panelRevisionKey(params.active_panel_ids)
    })
    const cursor = pageCursors.get(`${cursorScope}@${offset}`)
    if (cursor !== undefined) ipcParams.cursor = cursor

    // No structuredClone — buildIpcParams already strips Vue Proxies via spread
    const result = unwrapIpcResult(await api.cohort.getVariants(ipcParams))

    const nextCursor = (result as { next_cursor?: string }).next_cursor
    if (nextCursor !== undefined && generation === cursorGeneration) {
      if (pageCursors.size >= MAX_PAGE_CURSORS) pageCursors.clear()
      pageCursors.set(`${cursorScope}@${offset + params.limit}`, nextCursor)
    }
    return {
      data: result.data ?? [],
      total_count: result.total_count ?? 0,
      ...(result.counted === true ? { counted: true } : {})
    }
  }

  /**
   * Fetch per-column metadata for filter UI auto-detection
   */
  const fetchColumnMeta = async (): Promise<void> => {
    if (!api) return
    const epoch = resetEpoch
    const seq = ++columnMetaSeq

    try {
      const result = unwrapIpcResult(await api.cohort.getColumnMeta())
      if (epoch !== resetEpoch || seq !== columnMetaSeq) return
      columnMeta.value = result ?? []
    } catch (e) {
      if (epoch !== resetEpoch || seq !== columnMetaSeq) return
      logService.warn(
        'Failed to load column metadata: ' +
          (e instanceof Error
            ? e.message
            : isIpcError(e)
              ? (e.userMessage ?? e.message)
              : String(e)),
        'cohort'
      )
      columnMeta.value = []
    }
  }

  /**
   * Reset all state (for database context changes), or with `keepScope` all
   * but the genome build and variant type the user chose.
   */
  const reset = (options: { keepScope?: boolean } = {}): void => {
    resetEpoch++
    summaryStale.value = false
    rebuildPhase.value = null
    rebuildPhaseIndex.value = null
    rebuildPhaseTotal.value = null
    rebuildPhaseLabel.value = null
    columnMeta.value = []
    availableBuilds.value = []
    if (options.keepScope !== true) {
      genomeBuild.value = 'GRCh38'
      selectedVariantType.value = 'snv'
    }
    // Cursors belong to the database they were issued by.
    dropPageCursors()
  }

  return {
    summaryStale,
    rebuildPhase,
    rebuildPhaseIndex,
    rebuildPhaseTotal,
    rebuildPhaseLabel,
    columnMeta,
    genomeBuild,
    selectedVariantType,
    availableBuilds,
    loadAvailableBuilds,
    buildIpcParams,
    queryPage,
    dropPageCursors,
    fetchColumnMeta,
    reset,
    cleanupListeners,
    isActive,
    activate,
    deactivate
  }
}
