import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { expect, it } from 'vitest'

import { postgresInputError } from '../../../src/main/ipc/postgres-input-error'

const SQL_DIR = resolve(process.cwd(), 'src/main/storage/postgres/migrations/sql')

/**
 * A foreign key violation (23503) means "row missing" or "row still in use",
 * and only the server's message, in the server's language, says which. The app
 * answers "missing". A foreign key that blocks deletes would make that wrong.
 */
it('no foreign key blocks a delete, so a violation always means a missing row', () => {
  const blocking: string[] = []
  let total = 0
  for (const file of readdirSync(SQL_DIR).filter((name) => name.endsWith('.sql'))) {
    const sql = readFileSync(join(SQL_DIR, file), 'utf8').replace(/--.*$/gm, '')
    for (const match of sql.matchAll(/\bREFERENCES\s+(\S+?)\s*\([^)]*\)\s*([^,;)]*)/gi)) {
      total += 1
      if (!/ON\s+DELETE\s+(CASCADE|SET\s+NULL)/i.test(match[2])) blocking.push(match[1])
    }
  }
  expect(total).toBeGreaterThan(20)
  // users.created_by: the application never deletes a user, only deactivates.
  expect(blocking).toEqual(['"__schema__"."users"'])
})

it('does not depend on the language of the server message', () => {
  const german = {
    code: '23503',
    detail: 'Auf Schlüssel (id)=(1) wird noch aus Tabelle »case_comments« verwiesen.'
  }
  expect(postgresInputError(german)).toMatchObject({ code: 'NOT_FOUND' })
})
