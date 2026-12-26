/**
 * The cohort list when annotations, gene panels or families change: saved here, a filter on them loads
 * the list again; changed elsewhere, the list stays (`useChangesElsewhere`).
 */
import { inject, watch, type Ref } from 'vue'
import { AppStateKey } from '../../composables/useAppState'
import { readsChange, readsOf } from '../../composables/list-reads'
import { phenotypeChange } from '../../composables/phenotypeChanges'
import { familiesRead, useChangesElsewhere } from '../../composables/useChangesElsewhere'
import type { CohortQueryParams, UseCohortDataReturn } from '../../composables/useCohortData'
import type { AnnotationChangeEvent } from '../../../../shared/types/annotation-events'
import type { CohortVariant } from '../../../../shared/types/cohort'
import { isTrioMode } from '../../../../shared/types/inheritance'
import { logService } from '../../services/LogService'
import { formatError } from '../../utils/ipc-result'
import { isWebRuntime } from '../../utils/runtime-mode'

/**
 * Every tag or transcript set in any case can concern a row here, and only the server can
 * tell which: the page is loaded again, for all of them together.
 */
const TAGS_RELOAD_MS = 10_000
/** Rows at one position: other alleles, structural variants. */
const ROWS_AT_POSITION = 100

export function useCohortAnnotationChanges(options: {
  /** The filters as they are sent, wherever they were set. */
  request: () => Omit<CohortQueryParams, 'limit' | 'offset' | 'sort_by' | 'sort_order'>
  sortBy: Ref<ReadonlyArray<{ key: string }>>
  rows: Ref<CohortVariant[]>
  queryPage: UseCohortDataReturn['queryPage']
  isActive: Ref<boolean>
  isRowInUse: () => boolean
  forgetOtherPages: () => void
  refetchCurrentPage: () => Promise<void>
  /** Reloads now or once the view is shown. */
  requestReload: () => Promise<void>
}) {
  const reads = (): ReturnType<typeof readsOf> => readsOf(options.request(), options.sortBy.value)
  /** The filters or the order read what changed. A row has the annotations of all its carriers. */
  const listReads = (event: Pick<AnnotationChangeEvent, 'kind' | 'global'>): boolean =>
    readsChange(reads(), event, true)

  // The details panel follows the row it was opened from.
  const appState = inject(AppStateKey, null)
  function openRow(): CohortVariant | null {
    const open = appState?.selectedPanelVariant.value
    return open != null && 'variant_key' in open ? open : null
  }
  /** False when the open row is not among these. */
  function followRow(rows: CohortVariant[]): boolean {
    const open = openRow()
    const row = rows.find(({ variant_key }) => variant_key === open?.variant_key)
    if (row !== undefined && row.transcript !== open?.transcript) appState?.updatePanelVariant(row)
    return open === null || row !== undefined
  }
  watch(options.rows, followRow)

  /** The rows on screen are old, or the open one is not among them: it is read by itself. */
  async function readOpenRow(): Promise<void> {
    const open = openRow()
    if (open === null) return
    try {
      const { data } = await options.queryPage({
        column_filters: {
          chr: { operator: '=', value: open.chr },
          pos: { operator: '=', value: open.pos }
        },
        genome_build: open.genome_build,
        variant_type: open.variant_type,
        limit: ROWS_AT_POSITION,
        sort_order: 'desc',
        _count_needed: false
      })
      followRow(data)
    } catch (error) {
      logService.warn('The open variant could not be read again: ' + formatError(error), 'cohort')
    }
  }

  const { isOutOfDate, markUpToDate, noteChange } = useChangesElsewhere({
    caseId: () => null,
    dependsOn: listReads,
    filteredBy: () => {
      const {
        active_panel_ids: panels = [],
        analysis_group_id: family,
        inheritance_modes: modes = []
      } = options.request()
      const isAnyFamily = family === undefined && modes.some(isTrioMode)
      return {
        panels,
        families: isAnyFamily ? 'any' : familiesRead(family, modes),
        sex: reads().has('sex')
      }
    },
    tags: {
      readsRowsItself: false,
      forgetOtherPages: options.forgetOtherPages,
      reloadPage: async () => {
        await options.refetchCurrentPage()
        if (!followRow(options.rows.value)) await readOpenRow()
      },
      readOpenRow,
      canReload: () => options.isActive.value && !options.isRowInUse(),
      intervalMs: TAGS_RELOAD_MS
    }
  })

  // Phenotype scores are cells of the loaded pages.
  watch(phenotypeChange, (change) => {
    if (!isWebRuntime() || change === null) return
    noteChange(change.elsewhere && reads().has(change.input))
  })

  return {
    isOutOfDate,
    markUpToDate,
    /** Call after a save in this table. */
    annotationSaved: (): void => {
      if (!isWebRuntime()) return
      if ((['star', 'comment', 'acmg', 'tag'] as const).some((kind) => listReads({ kind }))) {
        void options.requestReload()
      }
    }
  }
}
