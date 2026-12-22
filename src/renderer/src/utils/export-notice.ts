import type { ExportResult } from '../../../shared/ipc/domains/export'

export type ExportedFile = Pick<ExportResult, 'filePath' | 'truncated' | 'rowCount' | 'totalCount'>

/** Snackbar text, color and timeout for a finished export; a cut file never reads as complete. */
export function exportNotice(result: ExportedFile): {
  message: string
  color: 'success' | 'warning'
  timeout: number
} {
  const { filePath, truncated, rowCount, totalCount } = result
  if (truncated !== true) {
    return { message: `Exported to ${filePath}`, color: 'success', timeout: 3000 }
  }
  const count = (n: number | undefined): string => n?.toLocaleString('en-US') ?? 'unknown'
  return {
    message:
      `Incomplete export: Excel's row limit cut the file to the first ${count(rowCount)} of ` +
      `${count(totalCount)} variants (${filePath}). Narrow the filters to export the rest.`,
    color: 'warning',
    timeout: -1
  }
}
