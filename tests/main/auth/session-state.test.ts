import { describe, it, expect, vi, beforeEach } from 'vitest'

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
  isStrictlyEnrolledDatabasePath
} from '../../../src/main/security/database-path-allowlist'
import {
  addAllowedExportRevealPath,
  isAllowedExportRevealPath
} from '../../../src/main/security/export-path-allowlist'
import { isDomainAllowed, setUserDomains } from '../../../src/shared/utils/url-validation'

describe('clearing a desktop session on lock (#295)', () => {
  beforeEach(() => zip.cleanupAllZipExtractions.mockClear())

  it('removes ZIP extractions and forgets enrolled paths and user link domains', () => {
    const base = process.platform === 'win32' ? 'C:\\data' : '/data'
    const sep = process.platform === 'win32' ? '\\' : '/'
    const token = 'a'.repeat(40)
    addAllowedImportPath(`${base}${sep}case.vcf`)
    registerTrustedImportPathEnrollmentToken(token)
    addAllowedDatabasePath(`${base}${sep}case.db`)
    addAllowedExportRevealPath(`${base}${sep}export.xlsx`)
    setUserDomains(['lab.example.org'])
    expect(isStrictlyEnrolledPath(`${base}${sep}case.vcf`)).toBe(true)
    expect(isDomainAllowed('lab.example.org')).toBe(true)

    clearSessionState()

    expect(zip.cleanupAllZipExtractions).toHaveBeenCalledOnce()
    expect(isStrictlyEnrolledPath(`${base}${sep}case.vcf`)).toBe(false)
    expect(isTrustedImportPathEnrollmentToken(token)).toBe(false)
    expect(isStrictlyEnrolledDatabasePath(`${base}${sep}case.db`)).toBe(false)
    expect(isAllowedExportRevealPath(`${base}${sep}export.xlsx`)).toBe(false)
    expect(isDomainAllowed('lab.example.org')).toBe(false)
  })
})
