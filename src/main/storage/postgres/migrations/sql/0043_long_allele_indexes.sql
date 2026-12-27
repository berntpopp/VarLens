-- Alleles, gene lists and other imported texts of any length.
--
-- A btree entry must fit in 2,704 bytes, and ref/alt were raw index columns:
-- an insertion of a few kilobases (a normal long-read SV call) failed its
-- whole import with "index row size exceeds btree maximum", and could not be
-- counted or annotated. A gene list has the same problem: SnpEff joins every
-- gene of a multi-megabase deletion with `&`. After this migration no btree
-- holds a raw text that a file can fill, except the contig name, which the
-- import bounds (src/shared/utils/contig.ts).
--
-- Only indexes change: no table is rewritten and no row is touched. The
-- variants table loses four indexes, three of them unused, and one shrinks.
-- The migration runs in the runner's transaction, so readers wait for the
-- index builds (measured: about 4 s per million variant rows).

-- An allele pair as one bounded key. Short pairs are kept as they are, so two
-- different ones never share a key; a long pair is its lengths and SHA-256.
-- The leading digit or `sha256:` keeps the two forms apart, the lengths keep
-- (A, CG) apart from (AC, G). ON CONFLICT must name this exact expression:
-- src/main/storage/postgres/allele-key-sql.ts. The `::text` casts matter:
-- `integer || text` is only STABLE, and PostgreSQL would then call the function
-- per row instead of inlining it (measured: gene summary writes take twice as long).
CREATE OR REPLACE FUNCTION "__schema__".allele_key(ref text, alt text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE
AS $$
  SELECT CASE
    WHEN octet_length(ref) + octet_length(alt) <= 1000
      THEN octet_length(ref)::text || ':' || ref || alt
    ELSE 'sha256:' || octet_length(ref)::text || ':' || octet_length(alt)::text || ':'
      || encode(sha256(replace(ref || alt, '\', '\\')::bytea), 'hex')
  END
$$;

-- Any other text as one bounded key, for unique indexes: itself when short, its
-- length and SHA-256 when long. The second condition keeps a short text that
-- looks like such a hash apart from the text it would stand for.
-- src/main/storage/postgres/allele-key-sql.ts names this expression.
CREATE OR REPLACE FUNCTION "__schema__".text_key(value text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE
AS $$
  SELECT CASE
    WHEN octet_length(value) <= 1000 AND NOT starts_with(value, 'sha256:') THEN value
    ELSE 'sha256:' || octet_length(value)::text || ':'
      || encode(sha256(replace(value, '\', '\\')::bytea), 'hex')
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
-- indexes that serve the gene and consequence sorts carry that collation. They
-- hold the first 200 characters: enough to find and order nearly every row,
-- the rest is compared on the row (src/shared/sql/indexed-text.ts).
DROP INDEX IF EXISTS "__schema__"."idx_variants_case_gene";
CREATE INDEX "idx_variants_case_gene"
  ON "__schema__"."variants_all" (case_id, left(gene_symbol COLLATE "C", 200));
DROP INDEX IF EXISTS "__schema__"."idx_variants_case_func";
CREATE INDEX "idx_variants_case_func"
  ON "__schema__"."variants_all" (case_id, left(func COLLATE "C", 200));
DROP INDEX IF EXISTS "__schema__"."idx_cvs_gene_covering";
CREATE INDEX "idx_cvs_gene_covering"
  ON "__schema__"."cohort_variant_summary" (left(gene_symbol COLLATE "C", 200), carrier_count);

-- Impact filters and sorts read impact_rank, and an STR row is read by its
-- variant: these four served nothing that needs an index.
DROP INDEX IF EXISTS "__schema__"."idx_variants_case_consequence";
DROP INDEX IF EXISTS "__schema__"."idx_cvs_covering_common";
DROP INDEX IF EXISTS "__schema__"."idx_str_disease";
DROP INDEX IF EXISTS "__schema__"."idx_str_repeat_id";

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

-- cohort_gene_variant_summary and cohort_gene_summary: one row per gene text.
ALTER TABLE "__schema__"."cohort_gene_variant_summary"
  DROP CONSTRAINT IF EXISTS "cohort_gene_variant_summary_pkey";
CREATE UNIQUE INDEX "cohort_gene_variant_summary_key"
  ON "__schema__"."cohort_gene_variant_summary"
  (("__schema__".text_key(gene_symbol)) COLLATE "C", chr, pos,
   ("__schema__".allele_key(ref, alt)) COLLATE "C");
ALTER TABLE "__schema__"."cohort_gene_summary"
  DROP CONSTRAINT IF EXISTS "cohort_gene_summary_pkey";
CREATE UNIQUE INDEX "cohort_gene_summary_key"
  ON "__schema__"."cohort_gene_summary" (("__schema__".text_key(gene_symbol)) COLLATE "C");

-- variant_transcripts
ALTER TABLE "__schema__"."variant_transcripts"
  DROP CONSTRAINT IF EXISTS "variant_transcripts_variant_id_transcript_id_key";
CREATE UNIQUE INDEX "variant_transcripts_variant_id_transcript_id_key"
  ON "__schema__"."variant_transcripts"
  (variant_id, ("__schema__".text_key(transcript_id)) COLLATE "C");

-- variant_annotations: the unique index also serves lookups by coordinate.
DROP INDEX IF EXISTS "__schema__"."idx_variant_annotations_coords";
ALTER TABLE "__schema__"."variant_annotations"
  DROP CONSTRAINT IF EXISTS "variant_annotations_build_key";
DROP INDEX IF EXISTS "__schema__"."variant_annotations_build_key";
CREATE UNIQUE INDEX "variant_annotations_build_key"
  ON "__schema__"."variant_annotations"
  (chr, pos, ("__schema__".allele_key(ref, alt)) COLLATE "C", genome_build);
