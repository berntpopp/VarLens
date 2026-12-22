/**
 * Filter utilities - pure functions for filter operations
 *
 * Barrel export for all filter utilities.
 * Import: `import { clearFilter, buildIpcParams, handleCustomNumericChange } from '@/utils/filters'`
 */

// Types re-exported from shared for convenience
export type { FilterState, ActiveFilter, FilterIpcParams } from '../../../../shared/types/filters'

// Default values
export { FILTER_DEFAULTS } from '../../../../shared/filters/filterDefaults'

// Clearing utilities
export { clearFilter, type FilterId } from './filterClearing'

// IPC serialization
export { buildFilterIpcParams, buildIpcParams } from './filterSerialization'

// Active filters computation
export {
  buildActiveFiltersList,
  formatAfPercent,
  summarizeCadd,
  summarizeGnomadAf,
  summarizeInternalFilters
} from './activeFilters'
export { activeMaxGnomadAf, activeMaxInternalAf, activeMinCadd } from './thresholds'
export { activeMaxCarriers, maxCarriersLabel, parseMaxCarriers } from './maxCarriers'

// Custom input handlers
export {
  handleCustomNumericChange,
  type ConversionMode,
  type HandleCustomChangeParams
} from './customHandlers'

// Shared constants
export {
  ACMG_FILTER_OPTIONS,
  ACMG_FILTER_OPTIONS_LONG,
  AF_PRESETS,
  CADD_PRESETS,
  IMPACT_PRESETS
} from './constants'

// Preset sync watchers
export {
  createPresetWatcher,
  type PresetOption,
  type CreatePresetWatcherParams
} from './presetSync'

// Database-backed preset application
export {
  applyPresetStateToFilters,
  buildPresetFilterJson,
  isPresetDiverged
} from './presetApplication'
