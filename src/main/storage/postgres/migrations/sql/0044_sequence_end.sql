-- end_pos of variants with several reference bases (#744, mirrors SQLite v63).
--
-- A deletion was stored without an end, so a region filter missed one that
-- starts before the region and reaches into it. Imports store the last base REF
-- covers now (src/shared/genome/sequence-end.ts, whose SQL is repeated here);
-- this fills the rows imported before. A replay finds nothing to fill.
UPDATE "__schema__"."variants_all"
   SET end_pos = pos + length(ref) - 1
 WHERE end_pos IS NULL AND length(ref) > 1 AND ref NOT LIKE '<%'
   AND ref NOT LIKE '%[%' AND ref NOT LIKE '%]%' AND alt NOT IN ('*', '.')
   AND alt NOT LIKE '<%' AND alt NOT LIKE '%[%' AND alt NOT LIKE '%]%';

-- A summary row holds the highest end of its carriers, which share one REF: the
-- same rule fills it, without a rebuild.
UPDATE "__schema__"."cohort_variant_summary"
   SET end_pos = pos + length(ref) - 1
 WHERE end_pos IS NULL AND length(ref) > 1 AND ref NOT LIKE '<%'
   AND ref NOT LIKE '%[%' AND ref NOT LIKE '%]%' AND alt NOT IN ('*', '.')
   AND alt NOT LIKE '<%' AND alt NOT LIKE '%[%' AND alt NOT LIKE '%]%';

-- Only an END of a file that is too low needs a recount. A summary already
-- waiting for a rebuild keeps its reason.
UPDATE "__schema__"."cohort_summary_state"
   SET is_stale = true,
       stale_reason = CASE WHEN is_stale THEN stale_reason
                           ELSE 'migration_0044_sequence_end' END,
       stale_at = CASE WHEN is_stale THEN stale_at ELSE now() END,
       last_rebuilt_at = COALESCE(last_rebuilt_at, now())
 WHERE id = 1
   AND EXISTS (
     SELECT 1 FROM "__schema__"."cohort_variant_summary"
      WHERE end_pos < pos + length(ref) - 1 AND length(ref) > 1 AND ref NOT LIKE '<%'
        AND ref NOT LIKE '%[%' AND ref NOT LIKE '%]%' AND alt NOT IN ('*', '.')
        AND alt NOT LIKE '<%' AND alt NOT LIKE '%[%' AND alt NOT LIKE '%]%');

-- The stored filter metadata of each case, as refreshColumnMetas computes it.
UPDATE "__schema__"."cohort_column_meta" m
   SET min_value = to_jsonb(b.min_value),
       max_value = to_jsonb(b.max_value),
       distinct_count = b.distinct_count,
       distinct_values = b.distinct_values
  FROM (
    SELECT e.case_id, MIN(e.end_pos) AS min_value, MAX(e.end_pos) AS max_value,
           COUNT(*) AS distinct_count,
           CASE WHEN COUNT(*) <= 50
                THEN jsonb_agg(e.end_pos::text ORDER BY e.end_pos::text COLLATE "C") END
             AS distinct_values
      FROM (SELECT DISTINCT case_id, end_pos FROM "__schema__"."variants_all"
             WHERE end_pos IS NOT NULL) e
     GROUP BY e.case_id
  ) b
 WHERE m.case_id = b.case_id AND m.column_name = 'end_pos'
   AND (m.min_value, m.max_value, m.distinct_count, m.distinct_values) IS DISTINCT FROM
       (to_jsonb(b.min_value), to_jsonb(b.max_value), b.distinct_count, b.distinct_values);
