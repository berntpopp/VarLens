/** Annotations saved in another tab of the user are announced, and read again. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { withSetup } from '../../utils/test-helpers'
import {
  caseRow,
  globalRow,
  mustBeRead,
  resetAnnotationCache,
  storeRead
} from '@renderer/composables/annotation-cache'
import { useAnnotationEvents } from '@renderer/composables/useAnnotationEvents'
import { EVENTS_RESYNC_DOM_EVENT } from '../../../src/shared/ipc/domains/jobs'
import { AnnotationDatabase } from '../helpers/annotation-database'

const isWeb = vi.hoisted(() => ({ value: true }))
vi.mock('@renderer/utils/runtime-mode', () => ({ isWebRuntime: () => isWeb.value }))

const AT = { chr: '1', pos: 100, ref: 'A', alt: 'T' }
const ROWS = [caseRow(1, 11, AT), caseRow(2, 11, AT), globalRow('GRCh38', AT)!]
const announce = new Set<(ev: { caseId: number }) => void>()

beforeEach(() => {
  isWeb.value = true
  resetAnnotationCache()
  const db = new AnnotationDatabase()
  Object.assign(db.api, {
    variants: {
      onAnnotationChanged: (listener: (ev: { caseId: number }) => void) => {
        announce.add(listener)
        return () => announce.delete(listener)
      }
    }
  })
  for (const row of ROWS) storeRead(row, null, 0)
})
afterEach(() => announce.clear())

it('the rows of the announced case are read again, all of them after a lost connection', () => {
  const [, app] = withSetup(() => useAnnotationEvents())
  for (const listener of announce) listener({ caseId: 1 })
  expect(ROWS.map(mustBeRead)).toEqual([true, false, false])
  window.dispatchEvent(new Event(EVENTS_RESYNC_DOM_EVENT))
  expect(ROWS.map(mustBeRead)).toEqual([true, true, true])
  app.unmount()
  expect(announce.size).toBe(0)
})

it('the desktop app, which gets no such events, does not subscribe', () => {
  isWeb.value = false
  const [, app] = withSetup(() => useAnnotationEvents())
  expect(announce.size).toBe(0)
  app.unmount()
})
