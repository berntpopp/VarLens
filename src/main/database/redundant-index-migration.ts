/**
 * Migration v60: indexes that answer no query another index does not.
 *
 * Each is a prefix of a wider index (or, `gene_notnull`, a subset of
 * idx_variants_gene), yet cost an extra write per imported and deleted row:
 *
 *   idx_variants_pos              (chr, pos)            -> idx_variants_coord_case
 *   idx_variants_chr_pos_ref_alt  (chr, pos, ref, alt)  -> idx_variants_coord_case
 *   idx_variants_type             (variant_type)        -> idx_variants_type_case
 *   idx_variants_gene_notnull     (gene_symbol) partial -> idx_variants_gene
 *   idx_vt_variant_id             (variant_id)          -> UNIQUE (variant_id, transcript_id)
 *   idx_variant_annotations_coords (chr, pos, ref, alt) -> UNIQUE (..., genome_build)
 *
 * Dropping an index only frees its pages: no table is read, so this is fast on
 * a genome-sized database too.
 */
import type { Database as DatabaseType } from 'better-sqlite3-multiple-ciphers'

/** The one index over variant coordinates; bulk imports keep it. */
export const VARIANT_COORD_INDEX = 'idx_variants_coord_case'

const REDUNDANT_INDEXES = [
  'idx_variants_pos',
  'idx_variants_chr_pos_ref_alt',
  'idx_variants_type',
  'idx_variants_gene_notnull',
  'idx_vt_variant_id',
  'idx_variant_annotations_coords'
]

/** Idempotent; the caller bumps user_version. */
export function dropRedundantIndexes(db: DatabaseType): void {
  db.exec(REDUNDANT_INDEXES.map((name) => `DROP INDEX IF EXISTS ${name};`).join('\n'))
}
