/**
 * What one desktop platform session (#295) leaves in the main process besides
 * its database: decrypted ZIP extractions on disk, the paths its dialogs
 * enrolled for import, database and export, and the extra link domains its
 * renderer configured. A lock clears all of it, so the next account signing
 * in on this computer starts from nothing the last one left.
 */
import { cleanupAllZipExtractions } from '../ipc/handlers/batch-import-logic'
import { clearAllowedDatabasePaths } from '../security/database-path-allowlist'
import { clearAllowedExportRevealPaths } from '../security/export-path-allowlist'
import { clearAllowedImportPaths } from '../security/import-path-allowlist'
import { setUserDomains } from '../../shared/utils/url-validation'

export function clearSessionState(): void {
  cleanupAllZipExtractions()
  clearAllowedImportPaths()
  clearAllowedDatabasePaths()
  clearAllowedExportRevealPaths()
  setUserDomains([])
}
