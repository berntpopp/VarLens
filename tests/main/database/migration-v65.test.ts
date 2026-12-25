/** Migration v65: the compound-het index of the cohort. It adds structure only; a job fills it. */
import Database from 'better-sqlite3-multiple-ciphers'
import { describe, expect, it } from 'vitest'

import { LATEST_SQLITE_SCHEMA_VERSION, runMigrations } from '../../../src/main/database/migrations'
import { initializeSchema } from '../../../src/main/database/schema'

const schemaOf = (db: Database.Database): unknown[] =>
  db
    .prepare(
      "SELECT type, name, sql FROM sqlite_master WHERE name LIKE '%compound_het%' ORDER BY 1, 2"
    )
    .all()

/** Takes a current database back to what v64 looked like. */
function rollBackToV64(db: Database.Database): void {
  const objects = schemaOf(db) as Array<{ type: string; name: string; sql: string | null }>
  for (const { type, name } of objects.filter((o) => o.type === 'trigger' || o.type === 'table')) {
    db.exec(`DROP ${type} IF EXISTS ${name}`)
  }
  db.pragma('user_version = 64')
}

describe('Migration v65: compound-het index', () => {
  it('gives an upgraded database what a new one has, also when it runs again', () => {
    const db = new Database(':memory:')
    initializeSchema(db)
    runMigrations(db)
    const created = schemaOf(db)
    expect(created).not.toEqual([])

    rollBackToV64(db)
    expect(schemaOf(db)).toEqual([])
    db.exec(`INSERT INTO cases (id, name, file_path, file_size, created_at)
             VALUES (1, 'old', '/old.vcf', 1, 0)`)
    runMigrations(db)
    expect(schemaOf(db)).toEqual(created)

    db.exec('UPDATE cases SET variant_count = 5')
    const changes = db.prepare('SELECT case_id, group_id FROM compound_het_changes')
    expect(changes.all()).toEqual([{ case_id: 1, group_id: 0 }])
    db.pragma('user_version = 64')
    runMigrations(db)
    expect(schemaOf(db)).toEqual(created)
    expect(changes.all()).toEqual([{ case_id: 1, group_id: 0 }])
    expect(db.pragma('user_version', { simple: true })).toBe(LATEST_SQLITE_SCHEMA_VERSION)
    db.close()
  })
})
