/**
 * How long an annotation write may go unanswered. The renderer then sends the
 * next write of the row, so the web client gives the request up at the same
 * moment: one that still waits in the network must not arrive after its successor.
 */
export const ANNOTATION_WRITE_TIMEOUT_MS = 5000
const PER_FURTHER_ROW_MS = 20

export const annotationWriteTimeoutMs = (rowCount = 1): number =>
  ANNOTATION_WRITE_TIMEOUT_MS + PER_FURTHER_ROW_MS * (rowCount - 1)

export const ANNOTATION_NOT_ANSWERED =
  'The database did not answer in time. The change may not be saved; the table shows what is stored.'
