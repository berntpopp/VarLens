/**
 * One ACMG quick-classify menu per table instead of one `<v-menu>` per row.
 *
 * A per-row v-menu mounts a VMenu + VOverlay (+ transition) for every row on
 * every page, although at most one is ever open. The table provides a single
 * shared menu; each row's ACMG button asks it to open, anchored to that
 * button and wired to that row's handlers. `AcmgQuickMenu.vue` renders it.
 */
import { inject, provide, type InjectionKey } from 'vue'
import type { AcmgClassification } from '../../../../shared/config/domain.config'
import type { Variant } from '../../../../shared/types/api'
import type { CohortVariant } from '../../../../shared/types/cohort'
import type { ShownAnnotation } from '../../composables/annotation-cache'
import { useSharedMenu, type SharedMenu } from './shared-menu'

/** A class picked in the menu, and what the row showed when it opened: only that is replaced. */
export type AcmgPick = [classification: AcmgClassification | null, shown?: ShownAnnotation]

export interface AcmgMenuRequest {
  /** Classification currently shown for the row (highlighted in the menu). */
  current: AcmgClassification | null
  /** Stored evidence decides the class: quick classes are disabled. */
  locked: boolean
  select: (classification: AcmgClassification | null) => void
  openEvidence: () => void
  /** The row's variant: the menu also offers the protein view for it. */
  variant?: Variant | CohortVariant
  /** Viewer: classification shown, not editable */
  readOnly?: boolean
}

export type AcmgQuickMenuState = SharedMenu<AcmgMenuRequest>

export const ACMG_QUICK_MENU_KEY: InjectionKey<AcmgQuickMenuState> = Symbol('acmg-quick-menu')

export function createAcmgQuickMenuState(): AcmgQuickMenuState {
  return useSharedMenu<AcmgMenuRequest>()
}

/** Called by a table: creates the shared menu and exposes it to its row cells. */
export function provideAcmgQuickMenu(): AcmgQuickMenuState {
  const state = createAcmgQuickMenuState()
  provide(ACMG_QUICK_MENU_KEY, state)
  return state
}

/** Called by a row cell: the table's shared menu, or null when rendered standalone. */
export function injectAcmgQuickMenu(): AcmgQuickMenuState | null {
  return inject(ACMG_QUICK_MENU_KEY, null)
}
