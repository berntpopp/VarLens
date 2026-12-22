-- Alleles of any length.
--
-- A btree entry must fit in 2,704 bytes, and ref/alt were raw index columns:
-- an insertion of a few kilobases (a normal long-read SV call) failed its
-- whole import with "index row size exceeds btree maximum", and could not be
-- counted or annotated. No btree holds a raw allele after this migration.
--
-- Only indexes change: no table is rewritten and no row is touched. The
-- variants table loses three indexes, two of them unused, and one shrinks.
-- The migration runs in the runner's transaction, so readers wait for the
-- index builds (measured: about 4 s per million variant rows).

-- An allele pair as one bounded key. Short pairs are kept as they are, so two
-- different ones never share a key; a long pair is its lengths and SHA-256.
-- The leading digit or `sha256:` keeps the two forms apart, the lengths keep
-- (A, CG) apart from (AC, G). ON CONFLICT must name this exact expression:
-- src/main/storage/postgres/allele-key-sql.ts.
CREATE OR REPLACE FUNCTION "__schema__".allele_key(ref text, alt text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE
AS $$
  SELECT CASE
    WHEN octet_length(ref) + octet_length(alt) <= 1000
      THEN octet_length(ref) || ':' || ref || alt
    ELSE 'sha256:' || octet_length(ref) || ':' || octet_length(alt) || ':'
      || encode(sha256(replace(ref || alt, '\', '\\')::bytea), 'hex')
  END
$$;

-- variants: coordinate lookups read the few rows at (chr, pos) and compare the
-- alleles there. coord_hash has no reader left; the BRIN index never could
-- answer a lookup, because rows are stored case by case.
DROP INDEX IF EXISTS "__schema__"."idx_variants_coord_hash_case";
DROP INDEX IF EXISTS "__schema__"."variants_brin_chr_pos";
DROP INDEX IF EXISTS "__schema__"."variants_coords";
CREATE INDEX "variants_coords" ON "__schema__"."variants_all" (chr, pos);

-- Text sorts bytewise on both backends (postgres-variant-columns.ts), so the
-- indexes that serve the gene and consequence sorts carry that collation.
DROP INDEX IF EXISTS "__schema__"."idx_variants_case_gene";
CREATE INDEX "idx_variants_case_gene"
  ON "__schema__"."variants_all" (case_id, gene_symbol COLLATE "C");
DROP INDEX IF EXISTS "__schema__"."idx_variants_case_func";
CREATE INDEX "idx_variants_case_func"
  ON "__schema__"."variants_all" (case_id, func COLLATE "C");
DROP INDEX IF EXISTS "__schema__"."idx_cvs_gene_covering";
CREATE INDEX "idx_cvs_gene_covering"
  ON "__schema__"."cohort_variant_summary" (gene_symbol COLLATE "C", carrier_count);

-- cohort_variant_summary: the identity, and the two genomic orders. The order
-- indexes end at pos: rows at one position are few and sorted when read.
ALTER TABLE "__schema__"."cohort_variant_summary"
  DROP CONSTRAINT IF EXISTS "cohort_variant_summary_pkey";
CREATE UNIQUE INDEX "cohort_variant_summary_key"
  ON "__schema__"."cohort_variant_summary"
  (chr, pos, ("__schema__".allele_key(ref, alt)) COLLATE "C", variant_type, genome_build);

DROP INDEX IF EXISTS "__schema__"."idx_cvs_chr_rank";
CREATE INDEX "idx_cvs_chr_rank" ON "__schema__"."cohort_variant_summary" (
  (CASE upper(CASE WHEN lower(substr(chr, 1, 3)) = 'chr' THEN substr(chr, 4) ELSE chr END) WHEN '1' THEN 1 WHEN '2' THEN 2 WHEN '3' THEN 3 WHEN '4' THEN 4 WHEN '5' THEN 5 WHEN '6' THEN 6 WHEN '7' THEN 7 WHEN '8' THEN 8 WHEN '9' THEN 9 WHEN '10' THEN 10 WHEN '11' THEN 11 WHEN '12' THEN 12 WHEN '13' THEN 13 WHEN '14' THEN 14 WHEN '15' THEN 15 WHEN '16' THEN 16 WHEN '17' THEN 17 WHEN '18' THEN 18 WHEN '19' THEN 19 WHEN '20' THEN 20 WHEN '21' THEN 21 WHEN '22' THEN 22 WHEN 'X' THEN 23 WHEN 'Y' THEN 24 WHEN 'M' THEN 25 WHEN 'MT' THEN 25 ELSE 100 END), chr COLLATE "C", pos
);
DROP INDEX IF EXISTS "__schema__"."idx_cvs_carrier_keyset";
CREATE INDEX "idx_cvs_carrier_keyset" ON "__schema__"."cohort_variant_summary" (
  (-COALESCE(carrier_count, -1)), (CASE upper(CASE WHEN lower(substr(chr, 1, 3)) = 'chr' THEN substr(chr, 4) ELSE chr END) WHEN '1' THEN 1 WHEN '2' THEN 2 WHEN '3' THEN 3 WHEN '4' THEN 4 WHEN '5' THEN 5 WHEN '6' THEN 6 WHEN '7' THEN 7 WHEN '8' THEN 8 WHEN '9' THEN 9 WHEN '10' THEN 10 WHEN '11' THEN 11 WHEN '12' THEN 12 WHEN '13' THEN 13 WHEN '14' THEN 14 WHEN '15' THEN 15 WHEN '16' THEN 16 WHEN '17' THEN 17 WHEN '18' THEN 18 WHEN '19' THEN 19 WHEN '20' THEN 20 WHEN '21' THEN 21 WHEN '22' THEN 22 WHEN 'X' THEN 23 WHEN 'Y' THEN 24 WHEN 'M' THEN 25 WHEN 'MT' THEN 25 ELSE 100 END), chr COLLATE "C", pos
);

-- cohort_gene_variant_summary
ALTER TABLE "__schema__"."cohort_gene_variant_summary"
  DROP CONSTRAINT IF EXISTS "cohort_gene_variant_summary_pkey";
CREATE UNIQUE INDEX "cohort_gene_variant_summary_key"
  ON "__schema__"."cohort_gene_variant_summary"
  (gene_symbol, chr, pos, ("__schema__".allele_key(ref, alt)) COLLATE "C");

-- variant_annotations: the unique index also serves lookups by coordinate.
DROP INDEX IF EXISTS "__schema__"."idx_variant_annotations_coords";
ALTER TABLE "__schema__"."variant_annotations"
  DROP CONSTRAINT IF EXISTS "variant_annotations_build_key";
DROP INDEX IF EXISTS "__schema__"."variant_annotations_build_key";
CREATE UNIQUE INDEX "variant_annotations_build_key"
  ON "__schema__"."variant_annotations"
  (chr, pos, ("__schema__".allele_key(ref, alt)) COLLATE "C", genome_build);
