import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'

import GroupBuilder from '../../../../src/renderer/src/components/association/GroupBuilder.vue'

const vuetify = createVuetify({ components, directives })

describe('GroupBuilder', () => {
  const allCases = Array.from({ length: 3000 }, (_, i) => ({
    id: i + 1,
    name: `case${i + 1}`,
    status: i % 2 === 0 ? 'affected' : 'unaffected',
    sex: 'female',
    cohortIds: []
  }))

  it('keeps every case selectable without mounting a checkbox for each', async () => {
    const wrapper = mount(GroupBuilder, {
      global: { plugins: [vuetify] },
      props: { label: 'Group A', allCases, cohortGroups: [], modelValue: [] }
    })
    expect(wrapper.text()).toContain('0 / 3000 cases')
    expect(wrapper.findAll('input[type=checkbox]').length).toBeLessThan(200)

    const selectAll = wrapper.findAllComponents({ name: 'VCheckbox' })[0]!
    await selectAll.vm.$emit('update:modelValue', true)
    expect(wrapper.emitted('update:modelValue')!.at(-1)![0]).toHaveLength(3000)
  })
})
