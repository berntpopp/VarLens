import {
  getCurrentDbPath,
  hasDbSwitchedSince,
  lastWrites,
  variantKey,
  type AnnotationWriteScope,
  type VariantCoords
} from './annotation-cache'

/**
 * Sends the writes of one field one after the other: requests may overtake
 * each other, and the older value would then stay in the database. A write
 * that had to wait is not sent into a database opened meanwhile.
 */
export function inWriteOrder<T>(
  scope: AnnotationWriteScope,
  coords: VariantCoords,
  fieldGroup: 'star' | 'acmg' | 'comment',
  send: () => Promise<T>
): Promise<T> {
  const row = scope.kind === 'case' ? `${scope.caseId}:${scope.variantId}` : `${scope.build}`
  const field = `${row}:${variantKey(coords)}:${fieldGroup}`
  const dbPath = getCurrentDbPath()
  const sendLater = (): Promise<T> => {
    if (hasDbSwitchedSince(dbPath)) throw new Error('another database was opened')
    return send()
  }
  const write = lastWrites.get(field)?.then(sendLater, sendLater) ?? send()
  lastWrites.set(field, write)
  const done = (): void => {
    if (lastWrites.get(field) === write) lastWrites.delete(field)
  }
  write.then(done, done)
  return write
}
