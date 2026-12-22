/**
 * Type definition for the filter state shared between FilterToolbar and FilterDrawer
 * via Vue provide/inject. This avoids circular imports and keeps the injection key typed.
 */

import type { ComputedRef } from 'vue'
import type { Tag } from '../../../shared/types/database-entities'
import type { FilterDrawerBaseState } from './filters/drawer/drawerState'

/**
 * Shape of the object provided by FilterToolbar under the 'filterDrawerState' key:
 * what both drawers share plus the filters only the case view has.
 */
export interface FilterDrawerState extends FilterDrawerBaseState {
  availableTags: ComputedRef<Tag[]>
  removeTagFilter: (tagId: number) => void
  caseId: ComputedRef<number>
}
