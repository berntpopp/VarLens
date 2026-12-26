import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { onDrive } from './drive-files'
import { whileDriveAnswers } from './drive-watch'

/**
 * Runs `work` with a local copy of a file, for work that must not wait for a drive: it
 * holds a lock, say. Rejects when the drive is lost while the file is copied.
 */
export async function withLocalCopy<T>(
  path: string,
  maxBytes: number,
  work: (copy: string) => Promise<T>
): Promise<T> {
  const copy = join(tmpdir(), `varlens-${randomUUID()}`)
  const copied = onDrive({ task: 'copyFile' }, path, copy, maxBytes)
  const remove = (): Promise<void> => onDrive({ task: 'removeFile' }, copy)
  try {
    await whileDriveAnswers(path, copied)
    return await work(copy)
  } finally {
    // Not before the copy is done, which may be long after it was given up.
    void copied.then(remove, remove).catch(() => undefined)
  }
}
