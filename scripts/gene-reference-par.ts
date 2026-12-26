/**
 * Pseudoautosomal (PAR) genes of the gene reference database belong on chrX.
 *
 * Ensembl lists every PAR gene twice, on X and on Y, but `gene_coordinates`
 * holds one row per gene and assembly. Standard references mask the Y copy, so
 * PAR calls are on chrX and a gene kept on Y never matches a variant.
 *
 * The two copies are the same sequence, so the X position is the Y position
 * plus a constant offset. Used by build-gene-reference-db.ts, and to correct an
 * existing database without downloading everything again:
 *
 *   npx tsx scripts/gene-reference-par.ts resources/gene_reference.db
 */

import Database from 'better-sqlite3-multiple-ciphers'
import { pathToFileURL } from 'node:url'
import { PAR_REGIONS } from '../src/shared/utils/par-regions'

/** Moves every gene that lies wholly inside a PAR of chrY to chrX; returns the number of rows changed. */
export function moveParGenesToX(db: Database.Database): number {
  const update = db.prepare(`
    UPDATE gene_coordinates
    SET chromosome = 'X', start_pos = start_pos + @offset, end_pos = end_pos + @offset
    WHERE assembly = @assembly AND chromosome = 'Y' AND start_pos >= @start AND end_pos <= @end
  `)
  const move = db.transaction(() => {
    let moved = 0
    for (const assembly of ['GRCh38', 'GRCh37'] as const) {
      const { X, Y } = PAR_REGIONS[assembly]
      Y.forEach(({ start, end }, i) => {
        moved += update.run({ assembly, start, end, offset: X[i].start - start }).changes
      })
    }
    return moved
  })
  return move()
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const db = new Database(process.argv[2], { fileMustExist: true })
  console.log(`Moved ${moveParGenesToX(db)} pseudoautosomal gene rows from chrY to chrX`)
  db.close()
}
