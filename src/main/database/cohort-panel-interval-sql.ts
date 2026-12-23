import { LONG_SPAN_BP, longSpanSql } from '../../shared/genome/sequence-end'

/**
 * Rows of `cvs` overlapping any region of one JSON parameter, i.e.
 * `chr = c AND pos <= end AND COALESCE(end_pos, pos) >= start` (a spanning
 * SV/CNV that covers a region counts — parity with the PG cohort query).
 * Region-driven, in two index ranges per region: rows starting inside it or at
 * most LONG_SPAN_BP before, then longer ones that start before it (idx_cvs_long_span). Seeking `pos <= end`
 * alone walks half a chromosome per region; an OR chain is no faster and
 * throws beyond ~1000 regions (expression depth, #491).
 */
export const COHORT_PANEL_INTERVAL_CONDITION = `cvs.rowid IN (
  WITH iv(chr, s, e) AS MATERIALIZED (
    SELECT value ->> 'chr', value ->> 'start', value ->> 'end' FROM json_each(?))
  SELECT pv.rowid FROM iv CROSS JOIN cohort_variant_summary pv
    WHERE pv.chr = iv.chr AND pv.pos BETWEEN iv.s - ${LONG_SPAN_BP} AND iv.e AND COALESCE(pv.end_pos, pv.pos) >= iv.s
  UNION ALL
  SELECT pv.rowid FROM iv CROSS JOIN cohort_variant_summary pv
    WHERE pv.chr = iv.chr AND pv.end_pos >= iv.s AND ${longSpanSql('pv.')} AND pv.pos < iv.s)`
