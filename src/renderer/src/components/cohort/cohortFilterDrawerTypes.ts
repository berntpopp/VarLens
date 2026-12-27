/**
 * Type definition for the filter state shared between CohortFilterBar and CohortFilterDrawer
 * via Vue provide/inject, the twin of the case view's filterDrawerTypes.ts.
 */

import type { Ref } from 'vue'
import type { FilterDrawerBaseState } from '../filters/drawer/drawerState'

/** Shape of the object provided by CohortFilterBar under the 'cohortFilterDrawerState' key. */
export interface CohortFilterDrawerState extends FilterDrawerBaseState {
  /** Every case in the database: the scope of the extension column filters */
  cohortCaseIds: Ref<number[]>
}
