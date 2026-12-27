import { mergeFirstPage } from './mergeFirstPage'

interface Page<T> {
  data: T[]
  /** Only the first page (offset 0) has to carry it. */
  total_count: number
}

/** Bounds one refresh; at 50 rows a page this is far beyond one refresh interval. */
const MAX_PAGES = 100

/**
 * Bring an already loaded, newest-first list up to date in place while rows
 * are being added on the server (cases finishing during a batch import) or
 * deleted there (by another session).
 *
 * Fetching only the first page is not enough: when more than one page of
 * rows was added since the previous refresh, the rows between the first page
 * and the previously loaded ones would be missing until the next full
 * reload. So this pages from the top until it reaches a row that was already
 * loaded, and goes on past it while the change of the total is not yet
 * explained by the rows seen to be new or missing, up to the end of the loaded
 * window. That finds a deleted case far down the list, and one that became
 * visible below newer ones, as parallel imports publish in a different order
 * than the cases were created.
 *
 * Loaded rows that the re-read part of the list no longer contains were
 * deleted on the server and are dropped. The result is a gap-free prefix of
 * the server list, so its length is the offset of the next infinite-scroll
 * page.
 */
export async function refreshNewestRows<T extends { id: number }>(args: {
  existing: T[]
  /** Total the list reported at its previous load or refresh. */
  previousTotal: number
  pageSize: number
  fetchPage: (offset: number) => Promise<Page<T>>
  /** Rows that changed: goes on until each of them was re-read, up to the end of the window. */
  changed?: ReadonlySet<number> | 'all'
}): Promise<{ rows: T[]; total: number }> {
  const { existing, previousTotal, pageSize, fetchPage, changed = new Set<number>() } = args
  const position = new Map(existing.map((row, index) => [row.id, index]))
  const first = await fetchPage(0)
  const total = first.total_count
  const grownBy = total - previousTotal

  const fetched: T[] = []
  const fetchedIds = new Set<number>()
  let knownCount = 0
  /** New rows among the fetched ones that sit above a loaded row. */
  let addedCount = 0
  /** Position, in the loaded list, of the deepest loaded row that was re-read. */
  let deepestKnown = -1
  /** Returns whether the page held any loaded row. */
  const take = (rows: T[]): boolean => {
    const knownBefore = knownCount
    for (const row of rows) {
      // A row can shift onto the next page while we are paging.
      if (fetchedIds.has(row.id)) continue
      fetchedIds.add(row.id)
      fetched.push(row)
      const at = position.get(row.id)
      if (at === undefined) continue
      knownCount++
      addedCount = fetched.length - knownCount
      deepestKnown = Math.max(deepestKnown, at)
    }
    return knownCount > knownBefore
  }
  take(first.data)
  const hasReadChanged = (): boolean =>
    changed !== 'all' && [...changed].every((id) => fetchedIds.has(id))

  let offset = first.data.length
  /** Every loaded row that still exists has been re-read. */
  let coveredLoadedWindow = first.data.length < pageSize || deepestKnown === existing.length - 1
  /** Without any loaded row up to here, they are all gone. */
  const lastOffset = existing.length + Math.max(0, grownBy) + pageSize
  for (let page = 1; page < MAX_PAGES && !coveredLoadedWindow; page++) {
    const missingCount = deepestKnown + 1 - knownCount
    if (deepestKnown >= 0 && addedCount - missingCount === grownBy && hasReadChanged()) break
    const reachedLoadedRows = deepestKnown >= 0
    const next = await fetchPage(offset)
    const anyKnown = take(next.data)
    offset += next.data.length
    coveredLoadedWindow =
      next.data.length < pageSize ||
      deepestKnown === existing.length - 1 ||
      (!anyKnown && (reachedLoadedRows || offset > lastOffset))
  }

  // Loaded rows above the deepest re-read one that did not come back are gone.
  const stillBelow = coveredLoadedWindow ? [] : existing.slice(deepestKnown + 1)
  return { rows: mergeFirstPage(stillBelow, fetched), total }
}
