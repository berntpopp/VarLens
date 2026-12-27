import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { createVuetify } from 'vuetify'
import CohortRebuildNotice from '../../../../src/renderer/src/components/cohort/CohortRebuildNotice.vue'

const notice = (stale: boolean) =>
  mount(CohortRebuildNotice, {
    global: { plugins: [createVuetify()] },
    props: { stale, phaseLabel: null, phaseIndex: null, phaseTotal: null }
  })

describe('CohortRebuildNotice', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    localStorage.clear()
  })
  afterEach(() => vi.useRealTimers())

  it('counts the seconds and estimates from the last finished rebuild', async () => {
    const wrapper = notice(true)
    await vi.advanceTimersByTimeAsync(7000)
    expect(wrapper.text()).toContain('Rebuilding cohort index — 7s elapsed')
    expect(wrapper.text()).not.toContain('last time')

    await wrapper.setProps({ stale: false })
    expect(wrapper.find('[role="status"]').exists()).toBe(false)
    await wrapper.setProps({ stale: true })
    expect(wrapper.text()).toContain('~7s last time')
  })

  it('does not take a rebuild it did not see the end of as an estimate', async () => {
    const wrapper = notice(true)
    await vi.advanceTimersByTimeAsync(3000)
    wrapper.unmount()
    expect(notice(true).text()).not.toContain('last time')
  })
})
