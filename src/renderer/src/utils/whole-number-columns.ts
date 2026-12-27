/** Numeric table columns that hold whole numbers; a filter on them takes no fraction. */
export const WHOLE_NUMBER_COLUMNS: ReadonlySet<string> = new Set([
  'pos',
  'end_pos',
  'sv_length',
  'carrier_count',
  'het_count',
  'hom_count',
  'sv.support',
  'sv.pe_support',
  'sv.sr_support',
  'sv.dr',
  'sv.dv',
  'sv.cipos_left',
  'sv.cipos_right',
  'sv.ciend_left',
  'sv.ciend_right',
  'cnv.copy_number',
  'cnv.copy_number_quality',
  'cnv.bin_count',
  'str.repeat_length',
  'str.normal_max',
  'str.pathologic_min'
])
