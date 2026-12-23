/** Saves queue up; the id they were made for is another case in the next database. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { defineComponent } from 'vue'

import { useDataInfoForm } from '../../../src/renderer/src/composables/useDataInfoForm'
import { EditedCaseNameKey } from '../../../src/renderer/src/composables/useUnsavedEdit'
import { unsavedEdits } from '../../../src/renderer/src/stores/database-switch'
import { useDatabaseStore } from '../../../src/renderer/src/stores/databaseStore'
import { createQueryPinia, queryPlugins } from '../helpers/with-queries'

describe('useDataInfoForm, database switch', () => {
  enableAutoUnmount(afterEach)

  it('does not save into the case with the same id of another database', async () => {
    let answer!: (info: unknown) => void
    const getDataInfo = vi.fn(() => new Promise((resolve) => (answer = resolve)))
    const upsertDataInfo = vi.fn(async (_id: number, updates: object) => updates)
    window.api = { caseMetadata: { getDataInfo, upsertDataInfo } } as never

    let form!: ReturnType<typeof useDataInfoForm>
    const pinia = createQueryPinia()
    mount(
      defineComponent({
        setup() {
          form = useDataInfoForm(
            () => 1,
            () => null
          )
          return () => null
        }
      }),
      {
        global: {
          plugins: queryPlugins(pinia),
          provide: { [EditedCaseNameKey as symbol]: () => 'alpha' }
        }
      }
    )
    const saveNotes = (text: string): void => {
      form.dataNotes.value = text
      void form.save()
    }
    saveNotes('first')
    await flushPromises()
    saveNotes('second') // waits for the first
    const unsaved = [...unsavedEdits].map((describe) => describe())
    expect(unsaved).toEqual(['Data info: data notes, case alpha'])

    useDatabaseStore().revision += 2
    answer(null)
    await flushPromises()

    expect(getDataInfo).toHaveBeenCalledOnce()
    expect(upsertDataInfo).not.toHaveBeenCalled()
  })
})
