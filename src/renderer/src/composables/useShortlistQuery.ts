/**
 * useShortlistQuery — reactive bridge between `ShortlistPanel` and the
 * `variants:shortlist` IPC handler.
 *
 * Wave 4 of the unified shortlist rollout. Exposes:
 *
 *   shortlistPresets   ComputedRef<FilterPreset[]> — visible presets whose
 *                      `filterJson.shortlist` is populated. Resilient to
 *                      missing `kind` during partial rollouts: the
 *                      presence of `filterJson.shortlist` is the source
 *                      of truth.
 *   selectedPresetId   Ref<number | null> — auto-selected to the first
 *                      shortlist preset when they load.
 *   result             Ref<ShortlistResult | null> — the envelope returned
 *                      by the IPC handler, or null on error.
 *   loading / error    Fetch state.
 *   refresh            Manual re-fetch. Useful for toolbar "Refresh" buttons
 *                      and test harnesses.
 *
 * Lifecycle note (spec §6):
 *
 *   The `variants:annotationChanged` subscription MUST be set up at the
 *   setup() top level, NOT inside `onMounted`. Nesting under `onMounted`
 *   leaves a race window during SSR / test renders where an early event
 *   can fire before the listener is wired. Subscribing at setup() top
 *   level + tearing down via `onBeforeUnmount(unsubscribe)` is
 *   deterministic across all rendering paths.
 *
 * Spec: .planning/specs/2026-04-11-unified-shortlist-ranked-view-design.md (§6)
 */

import { computed, inject, ref, shallowRef, markRaw, watch, onBeforeUnmount, type Ref } from 'vue'
import { AppStateKey } from './useAppState'
import { arePresetsChangedElsewhere, useFilterPresetStore } from './useFilterPresetStore'
import { useApiService } from './useApiService'
import { useSettingsStore } from '../stores/settingsStore'
import { phenotypeChange } from './phenotypeChanges'
import { shortlistConfigOf } from './useShortlistRankingEditor'
import { rulesetUsesHpoResnik } from '../../../shared/dsl/evaluate'
import { logService } from '../services/LogService'
import { unwrapIpcResult } from '../../../shared/types/errors'
import { formatError } from '../utils/ipc-result'
import type { ShortlistConfig, ShortlistResult } from '../../../shared/types/shortlist'
import type { AnnotationChangeEvent } from '../../../shared/types/api'
import type { FilterState } from '../../../shared/types/filters'
import { familiesRead, useChangesElsewhere } from './useChangesElsewhere'
import { followTranscripts, withTranscript } from '../queries/transcript-use'

const gatesOf = (config: ShortlistConfig): Array<Partial<FilterState>> => [
  config.baseFilters ?? {}, // a stored ranking may lack it
  ...Object.values(config.perTypeOverrides ?? {})
]

/** Such a change can add, remove or reorder rows of this ranking. */
function rankingReads(
  config: ShortlistConfig | null,
  { kind, global }: AnnotationChangeEvent
): boolean {
  if (config === null) return false
  const is = (...kinds: Array<typeof kind>): boolean => kind === 'any' || kinds.includes(kind)
  // Every ranking scores the impact.
  if (is('transcript') && global === undefined) return true
  if (is('star') && global === undefined && config.rankConfig.pinStarredTop === true) {
    return true
  }
  return gatesOf(config).some((gate) => {
    const isInScope = global === undefined || gate.annotationScope === 'all'
    return (
      (is('tag', 'tag-list') && global === undefined && (gate.tagIds?.length ?? 0) > 0) ||
      (is('comment') && gate.hasCommentOnly === true) ||
      (is('star') && isInScope && gate.starredOnly === true) ||
      (is('acmg') && isInScope && (gate.acmgClassifications?.length ?? 0) > 0)
    )
  })
}

export function useShortlistQuery(caseId: Ref<number>) {
  const presetStore = useFilterPresetStore()
  const appState = inject(AppStateKey, null)
  const { api } = useApiService()

  // Defensive: make sure the shared preset store is populated. `FilterToolbar`
  // normally loads presets on its own `onMounted`, but when ShortlistPanel is
  // the active (default) tab on first render, `v-show` mounts the toolbar AND
  // the panel in the same tick — without this call the toolbar's async load
  // would race the shortlist auto-select and leave the picker empty on cold
  // starts. Idempotent: if the store is already populated, the roundtrip
  // just overwrites with the same data.
  void presetStore.loadPresets()

  // Shortlist presets only; the filter presets of the drawer are a separate list.
  const shortlistPresets = presetStore.visibleShortlistPresets
  const presetsLoading = presetStore.loading

  const selectedPresetId = ref<number | null>(null)

  // `result` holds the shortlist envelope. Use `shallowRef` so Vue does not
  // deep-walk the row buffer into reactive proxies, and `markRaw` each ingested
  // row on assignment (below) to cut per-row proxy overhead on the hot path.
  const result = shallowRef<ShortlistResult | null>(null)
  const loading = ref(false)
  const error = ref<Error | null>(null)

  // ─── Concurrent-fetch race guard ────────────────────────────────────────────
  // `fetch()` can fire from several reactive sources simultaneously:
  //   - preset selection change
  //   - case id change (parent route navigation)
  //   - annotation-changed broadcast
  //   - manual refresh() button
  // A slower earlier request can resolve AFTER a newer one, which would
  // otherwise overwrite `result` with stale data. We tag every fetch with
  // a monotonically increasing id and only commit its result when the id
  // still matches the most-recently-issued request.
  let nextRequestId = 0
  let activeRequestId = 0

  function currentConfig(): ShortlistConfig | null {
    const preset = shortlistPresets.value.find((p) => p.id === selectedPresetId.value)
    return preset === undefined ? null : shortlistConfigOf(preset)
  }

  // Changed elsewhere: the ranking stays until it is refreshed. Changed here:
  // the subscription further down.
  const { isOutOfDate, markUpToDate } = useChangesElsewhere({
    caseId: () => caseId.value,
    dependsOn: (event) => rankingReads(currentConfig(), event),
    filteredBy: () => {
      const config = currentConfig()
      const gates = config === null ? [] : gatesOf(config)
      const modes = gates.flatMap((gate) => gate.inheritanceModes ?? [])
      return {
        panels: gates.flatMap((gate) => gate.activePanelIds ?? []),
        families: gates.flatMap((gate) => familiesRead(gate.analysisGroupId, modes))
      }
    }
  })

  followTranscripts({
    isShown: (variantId) => result.value?.rows.some((row) => row.id === variantId) === true,
    show: (variantId, fields) => {
      if (result.value === null) return
      const rows = withTranscript(result.value.rows, variantId, fields).map((row) => markRaw(row))
      result.value = { ...result.value, rows }
    }
  })

  /**
   * Run the shortlist query for the current `selectedPresetId` + `caseId`.
   * Without a selected preset there is no result.
   */
  async function fetch(): Promise<void> {
    const presetId = selectedPresetId.value
    if (presetId == null) {
      // No ranking left: drop its rows, and any answer still on the way.
      activeRequestId = ++nextRequestId
      result.value = null
      loading.value = false
      return
    }
    if (api === undefined) return

    const currentCaseId = caseId.value
    const requestId = ++nextRequestId
    activeRequestId = requestId

    loading.value = true
    error.value = null
    markUpToDate()
    try {
      const envelope = unwrapIpcResult(
        await api.variants.shortlist({
          caseId: currentCaseId,
          presetId
        })
      )
      // Drop stale results — a newer request has been issued since this
      // call started, so we let the newer call commit its own state.
      if (requestId !== activeRequestId) return
      // `markRaw` each ingested row so Vue never wraps them in reactive
      // proxies. Paired with the `shallowRef` above this keeps the shortlist
      // row buffer proxy-free on the hot path.
      result.value = { ...envelope, rows: envelope.rows.map((r) => markRaw(r)) }
      logService.info(
        `shortlist loaded: ${envelope.rows.length} rows in ${envelope.elapsedMs}ms`,
        'shortlist.fetch'
      )
    } catch (e) {
      if (requestId !== activeRequestId) return
      error.value = e instanceof Error ? e : new Error(formatError(e))
      result.value = null
      logService.error(`shortlist fetch failed: ${error.value.message}`, 'shortlist.fetch')
    } finally {
      if (requestId === activeRequestId) {
        loading.value = false
      }
    }
  }

  /** The ranking the result was computed with, so an edited one is noticed. */
  const selectedConfig = computed(() => {
    const preset = shortlistPresets.value.find((p) => p.id === selectedPresetId.value)
    return preset === undefined ? null : JSON.stringify(preset.filterJson)
  })

  // Re-fetch when the selected preset (id or saved content) or the case id
  // changes. `immediate` is intentionally false — the auto-select watcher below
  // assigns `selectedPresetId` on first run, which in turn wakes this watcher.
  let previousCaseId: number | null = caseId.value
  watch([selectedPresetId, selectedConfig, caseId], ([presetId], [previousPresetId]) => {
    // Somebody else edited the ranking on screen: its rows stay until it is refreshed.
    const isSameList = presetId === previousPresetId && caseId.value === previousCaseId
    if (isSameList && result.value !== null && arePresetsChangedElsewhere()) {
      isOutOfDate.value = true
      return
    }
    if (caseId.value !== previousCaseId) {
      previousCaseId = caseId.value
      result.value = null
    }
    void fetch()
  })

  // Score inputs changed: HPO data installed, or this case's sex (CNV and STR scores) or
  // HPO terms edited (the latter only matters when the selected ranking reads hpo_resnik).
  watch(phenotypeChange, (change) => {
    if (change === null || (change.caseId ?? caseId.value) !== caseId.value) return
    if (change.caseId !== null && change.input === 'hpo') {
      if (!rulesetUsesHpoResnik(currentConfig()?.rankConfig?.ruleset)) return
    }
    if (change.elsewhere) isOutOfDate.value = true
    else void fetch()
  })

  // Auto-select the default ranking (Settings → Shortlist ranking), else the
  // first shortlist preset, when they load (async). Runs with `immediate: true`
  // so the initial render path doesn't wait for a preset store round-trip
  // before kicking off the fetch pipeline. The same choice is made again when
  // the selected ranking was deleted or hidden.
  const settings = useSettingsStore()
  watch(
    shortlistPresets,
    (presets) => {
      if (presets.some((p) => p.id === selectedPresetId.value)) return
      const preferred = presets.find((p) => p.id === settings.defaultShortlistPresetId)
      const next = preferred ?? presets[0]
      if (selectedPresetId.value !== null && presets.length > 0 && arePresetsChangedElsewhere()) {
        appState?.showSnack(
          `The selected ranking no longer exists or is hidden. "${next.name}" is shown now.`,
          'warning',
          { timeout: -1 }
        )
      }
      selectedPresetId.value = next?.id ?? null
    },
    { immediate: true }
  )

  // ─── Annotation-change subscription (setup() top-level) ────────────────────
  //
  // MUST be here, not inside onMounted. See lifecycle note in the module
  // docblock above. Tear down via onBeforeUnmount so component teardown
  // fires the unsubscribe exactly once.
  //
  // When running outside Electron (`api === undefined`) there is no IPC to
  // subscribe to, so we install a no-op unsubscribe to keep the cleanup
  // path uniform.
  const unsubscribeAnnotations: () => void =
    api !== undefined
      ? api.variants.onAnnotationChanged((ev: AnnotationChangeEvent) => {
          // Tags neither rank nor pin.
          if (ev.elsewhere !== true && ev.caseId === caseId.value && ev.kind !== 'tag') {
            void fetch()
          }
        })
      : () => {}
  onBeforeUnmount(() => {
    unsubscribeAnnotations()
  })

  async function refresh(): Promise<void> {
    if (shortlistPresets.value.length === 0) {
      await presetStore.loadPresets()
      return
    }
    await fetch()
  }

  return {
    shortlistPresets,
    selectedPresetId,
    result,
    loading,
    error,
    refresh,
    isOutOfDate,
    presetsLoading
  }
}
