/**
 * These read before they write. While the drive does not answer that read, nothing but the
 * page knows that something is not saved: whoever quits then must be asked.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { effectScope } from 'vue'
import { globalRow } from '../../../src/renderer/src/composables/annotation-cache'
import { writeAnnotations } from '../../../src/renderer/src/composables/annotation-writes'
import { createOnce } from '../../../src/renderer/src/composables/createOnce'
import { useCaseMetadata } from '../../../src/renderer/src/composables/useCaseMetadata'
import { forgetSaves, isSaving, trackSave } from '../../../src/renderer/src/stores/saves-under-way'
import { createMockApi } from '../../utils/mock-api'

const never = <T>(): Promise<T> => new Promise(() => undefined)

describe('a save whose read is not answered', () => {
  let api: ReturnType<typeof createMockApi>

  beforeEach(() => {
    api = createMockApi()
    window.api = api as unknown as typeof window.api
    forgetSaves()
  })

  it.each<[string, () => unknown]>([
    [
      'of an annotation',
      () =>
        writeAnnotations(window.api, {
          rows: [globalRow('GRCh38', { chr: '1', pos: 1, ref: 'A', alt: 'T' })!],
          change: { global_comment: 'typed' },
          beforeSend: never,
          send: never
        })
    ],
    [
      'of a new record that may exist already',
      () => createOnce<{ id: number }>(never)(() => true, never)
    ],
    [
      'of the status of a case',
      () => {
        api.caseMetadata.upsert = vi.fn(never) as never
        return effectScope().run(() => useCaseMetadata().updateStatus(1, 'affected', null))
      }
    ]
  ])('%s is known', (_what, save) => {
    expect(isSaving()).toBe(false)
    void save()
    expect(isSaving()).toBe(true)
  })

  it('is over when it failed, and when another database is shown', async () => {
    await expect(
      createOnce<{ id: number }>(async () => Promise.reject(new Error('refused')))(
        () => true,
        never
      )
    ).rejects.toThrow('refused')
    expect(isSaving()).toBe(false)

    void trackSave(never())
    expect(isSaving()).toBe(true)
    forgetSaves()
    expect(isSaving()).toBe(false)
  })
})
