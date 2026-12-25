import type { Database } from 'better-sqlite3-multiple-ciphers'
import { realpathSync, statfsSync } from 'node:fs'
import { DATABASE_CONFIG } from '../../shared/config'

/** `f_type` of NFS, SMB 1 to 3, FUSE (sshfs), AFS, Ceph and 9P (WSL, virtual machines). */
const NETWORK_FILE_SYSTEMS = new Set([
  0x6969, 0x517b, 0xff534d42, 0xfe534d42, 0x65735546, 0x5346414f, 0x00c36400, 0x01021997
])

export function isOnNetworkDrive(path: string, platform = process.platform): boolean {
  try {
    // Windows names the server here also for a drive that has a letter.
    if (platform === 'win32') return /^\\\\(?![?.]\\[a-z]:)/i.test(realpathSync.native(path))
    // Every drive but the system's: macOS numbers its file systems anew at each start.
    if (platform === 'darwin') return realpathSync(path).startsWith('/Volumes/')
    return NETWORK_FILE_SYSTEMS.has(statfsSync(path).type >>> 0)
  } catch {
    return true
  }
}

/**
 * Memory-mapped reads, but not from a network drive: when that goes away, a failed read
 * is no error that SQLite can report but ends the whole app. Not for the main thread.
 */
export function applyMmapSize(db: Database): void {
  if (!db.memory && isOnNetworkDrive(db.name)) return
  db.pragma(`mmap_size = ${DATABASE_CONFIG.MMAP_SIZE_BYTES}`)
}
