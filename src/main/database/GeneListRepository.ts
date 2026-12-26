import { randomUUID } from 'node:crypto'

import { BaseRepository, laterStamp } from './BaseRepository'
import type { GeneList, GeneListWithCount, RegionFile } from './types'
import { TransactionError } from './errors'
import { MAX_BED_FILTER_DECOMPRESSED_BYTES } from '../import/vcf/bed-filter'
import { readBedEntries, type BedEntry, type BedReaderOptions } from '../import/vcf/bed-reader'
import { resolveMaxDecompressedBytes } from '../import/stream-utils'

export const SQLITE_REGION_FILE_INSERT_CHUNK_SIZE = 10_000

export class GeneListRepository extends BaseRepository {
  // ============================================================
  // Gene Lists
  // ============================================================

  listGeneLists(): GeneListWithCount[] {
    return this.execAll<GeneListWithCount>(
      this.kysely
        .selectFrom('gene_lists as gl')
        .leftJoin('gene_list_items as gli', 'gl.id', 'gli.gene_list_id')
        .selectAll('gl')
        .select(({ fn }) => fn.count<number>('gli.id').as('gene_count'))
        .groupBy('gl.id')
        .orderBy('gl.name')
    )
  }

  getGeneList(id: number): GeneList | null {
    return (
      this.execFirst<GeneList>(
        this.kysely.selectFrom('gene_lists').selectAll().where('id', '=', id)
      ) ?? null
    )
  }

  createGeneList(name: string, description?: string | null): GeneList {
    const now = Date.now()
    return this.execFirst<GeneList>(
      this.kysely
        .insertInto('gene_lists')
        .values({ name, description: description ?? null, created_at: now, updated_at: now })
        .returningAll()
    ) as GeneList
  }

  updateGeneList(id: number, updates: { name?: string; description?: string | null }): GeneList {
    const updateObj: Record<string, string | null> = {}
    if (updates.name !== undefined) updateObj.name = updates.name
    if (updates.description !== undefined) updateObj.description = updates.description

    return this.execFirst<GeneList>(
      this.kysely
        .updateTable('gene_lists')
        .set({ ...updateObj, updated_at: laterStamp() })
        .where('id', '=', id)
        .returningAll()
    ) as GeneList
  }

  deleteGeneList(id: number): void {
    this.execRun(this.kysely.deleteFrom('gene_lists').where('id', '=', id))
  }

  getGeneListGenes(listId: number): string[] {
    const rows = this.execAll<{ gene_symbol: string }>(
      this.kysely
        .selectFrom('gene_list_items')
        .select('gene_symbol')
        .where('gene_list_id', '=', listId)
        .orderBy('gene_symbol')
    )
    return rows.map((r) => r.gene_symbol)
  }

  setGeneListGenes(listId: number, genes: string[]): void {
    this.runTransaction(() => {
      this.execRun(this.kysely.deleteFrom('gene_list_items').where('gene_list_id', '=', listId))
      // Prepare statement once outside the loop for O(1) compilation overhead
      const insertStmt = this.db.prepare(
        'INSERT OR IGNORE INTO gene_list_items (gene_list_id, gene_symbol) VALUES (?, ?)'
      )
      for (const gene of genes) {
        const trimmed = gene.trim().toUpperCase()
        if (trimmed !== '') {
          insertStmt.run(listId, trimmed)
        }
      }
      this.execRun(
        this.kysely
          .updateTable('gene_lists')
          .set({ updated_at: laterStamp() })
          .where('id', '=', listId)
      )
    })
  }

  // ============================================================
  // Region Files (BED)
  // ============================================================

  listRegionFiles(): RegionFile[] {
    return this.execAll<RegionFile>(
      this.kysely.selectFrom('region_files').selectAll().orderBy('name')
    )
  }

  createRegionFile(name: string, description: string | null): RegionFile {
    const now = Date.now()
    return this.execFirst<RegionFile>(
      this.kysely
        .insertInto('region_files')
        .values({
          name,
          description,
          region_count: 0,
          total_bases: 0,
          created_at: now,
          updated_at: now
        })
        .returningAll()
    ) as RegionFile
  }

  deleteRegionFile(id: number): void {
    this.execRun(this.kysely.deleteFrom('region_files').where('id', '=', id))
  }

  async importBedFile(
    fileId: number,
    filePath: string,
    options: BedReaderOptions = {}
  ): Promise<RegionFile> {
    const stagingTable = `region_file_import_${randomUUID().replace(/-/gu, '')}`
    this.db.exec(
      `CREATE TABLE "${stagingTable}" (
        chr TEXT NOT NULL,
        start_pos INTEGER NOT NULL,
        end_pos INTEGER NOT NULL,
        label TEXT
      )`
    )
    try {
      const insertEntry = this.db.prepare(
        `INSERT INTO "${stagingTable}" (chr, start_pos, end_pos, label) VALUES (?, ?, ?, ?)`
      )
      const insertChunk = this.db.transaction((entries: BedEntry[]) => {
        for (const entry of entries) {
          insertEntry.run(entry.chr, entry.start, entry.end, entry.label ?? null)
        }
      })
      const persistChunk = (entries: BedEntry[]): void => {
        try {
          insertChunk(entries)
        } catch (error) {
          throw asTransactionError(error)
        }
      }
      const maxBytes = Math.min(resolveMaxDecompressedBytes(), MAX_BED_FILTER_DECOMPRESSED_BYTES)
      let regionCount = 0
      let totalBases = 0
      let chunk: BedEntry[] = []
      for await (const entry of readBedEntries(filePath, maxBytes, options)) {
        chunk.push(entry)
        regionCount += 1
        totalBases = addSafeBaseCount(totalBases, entry.end - entry.start)
        if (chunk.length === SQLITE_REGION_FILE_INSERT_CHUNK_SIZE) {
          persistChunk(chunk)
          chunk = []
        }
      }
      if (chunk.length > 0) persistChunk(chunk)

      return this.replaceRegionFileEntries(fileId, stagingTable, regionCount, totalBases)
    } finally {
      this.db.exec(`DROP TABLE IF EXISTS "${stagingTable}"`)
    }
  }

  private replaceRegionFileEntries(
    fileId: number,
    stagingTable: string,
    regionCount: number,
    totalBases: number
  ): RegionFile {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.execRun(
        this.kysely.deleteFrom('region_file_entries').where('region_file_id', '=', fileId)
      )
      this.db
        .prepare(
          `INSERT INTO region_file_entries
            (region_file_id, chr, start_pos, end_pos, label)
           SELECT ?, chr, start_pos, end_pos, label FROM "${stagingTable}"`
        )
        .run(fileId)
      this.execRun(
        this.kysely
          .updateTable('region_files')
          .set({ region_count: regionCount, total_bases: totalBases, updated_at: Date.now() })
          .where('id', '=', fileId)
      )
      const result = this.execFirst<RegionFile>(
        this.kysely.selectFrom('region_files').selectAll().where('id', '=', fileId)
      ) as RegionFile
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      if (this.db.inTransaction) this.db.exec('ROLLBACK')
      throw asTransactionError(error)
    }
  }
}

function addSafeBaseCount(total: number, increment: number): number {
  const next = total + increment
  if (!Number.isSafeInteger(next)) {
    throw new RangeError('BED total base count exceeds the safe integer range')
  }
  return next
}

function asTransactionError(error: unknown): TransactionError {
  return error instanceof TransactionError
    ? error
    : new TransactionError('Transaction failed', error instanceof Error ? error : undefined)
}
