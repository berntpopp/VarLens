import { describe, it, expect, vi, beforeEach } from 'vitest'
import { sep } from 'node:path'

const zip = vi.hoisted(() => ({ cleanupAllZipExtractions: vi.fn() }))
vi.mock('../../../src/main/ipc/handlers/batch-import-logic', () => zip)

import { clearSessionState } from '../../../src/main/auth/session-state'
import {
  addAllowedImportPath,
  isStrictlyEnrolledPath,
  registerTrustedImportPathEnrollmentToken,
  isTrustedImportPathEnrollmentToken
} from '../../../src/main/security/import-path-allowlist'
import {
  addAllowedDatabasePath,
  isAllowedDatabasePath
} from '../../../src/main/security/database-path-allowlist'
import {
  addAllowedExportRevealPath,
  isAllowedExportRevealPath
} from '../../../src/main/security/export-path-allowlist'
import type { DatabaseManager } from '../../../src/main/services/DatabaseManager'
import { isDomainAllowed, setUserDomains } from '../../../src/shared/utils/url-validation'

const emptyManager = {
  getCurrentPath: () => null,
  getRecentDatabases: () => []
} as unknown as DatabaseManager

describe('clearing a desktop session on lock (#295)', () => {
  beforeEach(() => zip.cleanupAllZipExtractions.mockClear())

  it('removes ZIP extractions and forgets enrolled paths and user link domains', async () => {
    const base = process.platform === 'win32' ? 'C:\\data' : '/data'
    const token = 'a'.repeat(40)
    await addAllowedImportPath(`${base}${sep}case.vcf`)
    registerTrustedImportPathEnrollmentToken(token)
    await addAllowedDatabasePath(`${base}${sep}case.db`)
    await addAllowedExportRevealPath(`${base}${sep}export.xlsx`)
    setUserDomains(['lab.example.org'])
    expect(await isStrictlyEnrolledPath(`${base}${sep}case.vcf`)).toBe(true)
    expect(await isAllowedDatabasePath(`${base}${sep}case.db`, () => emptyManager)).toBe(true)
    expect(await isAllowedExportRevealPath(`${base}${sep}export.xlsx`)).toBe(true)
    expect(isDomainAllowed('lab.example.org')).toBe(true)

    clearSessionState()

    expect(zip.cleanupAllZipExtractions).toHaveBeenCalledOnce()
    expect(await isStrictlyEnrolledPath(`${base}${sep}case.vcf`)).toBe(false)
    expect(isTrustedImportPathEnrollmentToken(token)).toBe(false)
    expect(await isAllowedDatabasePath(`${base}${sep}case.db`, () => emptyManager)).toBe(false)
    expect(await isAllowedExportRevealPath(`${base}${sep}export.xlsx`)).toBe(false)
    expect(isDomainAllowed('lab.example.org')).toBe(false)
  })
})
