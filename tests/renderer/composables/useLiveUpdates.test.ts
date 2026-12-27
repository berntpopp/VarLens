/** Web: the footer says while changes of others do not arrive. */
import { afterEach, expect, it } from 'vitest'
import { effectScope } from 'vue'
import { useLiveUpdatesInterrupted } from '@renderer/composables/useLiveUpdates'
import { EVENTS_INTERRUPTED_DOM_EVENT } from '../../../src/shared/ipc/domains/jobs'

const scope = effectScope()
afterEach(() => scope.stop())

it('follows the web client', () => {
  const isInterrupted = scope.run(useLiveUpdatesInterrupted)!
  const tell = (detail: boolean): void =>
    void window.dispatchEvent(new CustomEvent(EVENTS_INTERRUPTED_DOM_EVENT, { detail }))
  expect(isInterrupted.value).toBe(false)
  tell(true)
  expect(isInterrupted.value).toBe(true)
  tell(false)
  expect(isInterrupted.value).toBe(false)
  scope.stop()
  tell(true)
  expect(isInterrupted.value).toBe(false)
})
