import { describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'
import DecimalField from '../../../../src/renderer/src/components/filters/DecimalField.vue'
import { DECIMAL_INPUT_ERROR } from '../../../../src/renderer/src/utils/parse-decimal'

const vuetify = createVuetify({ components, directives })

function field(props: Record<string, unknown> = {}) {
  const wrapper = mount(DecimalField, {
    global: { plugins: [vuetify] },
    props: {
      label: 'Threshold',
      modelValue: null as number | null,
      'onUpdate:modelValue': (modelValue: number | null | undefined) =>
        wrapper.setProps({ modelValue }),
      ...props
    }
  })
  const input = wrapper.find('input')
  return {
    wrapper,
    input,
    shown: () => (input.element as HTMLInputElement).value,
    value: () => wrapper.props('modelValue')
  }
}

describe('DecimalField', () => {
  it('is no type="number" field: that drops the decimal separator of another language', () => {
    const { input } = field()
    expect(input.attributes('type')).not.toBe('number')
    expect(input.attributes('inputmode')).toBe('decimal')
  })

  it.each(['0,05', '0.05'])('reads %j as the same number and keeps what was typed', async (raw) => {
    const f = field()
    await f.input.setValue(raw)
    expect(f.value()).toBe(0.05)
    expect(f.shown()).toBe(raw)
    await f.input.trigger('blur')
    expect(f.shown()).toBe('0.05')
  })

  it('keeps unusable text with its error after the field is left', async () => {
    const f = field({ modelValue: 5 })
    await f.input.setValue('1,000.5')
    await f.input.trigger('blur')
    expect(f.value()).toBeNull()
    expect(f.shown()).toBe('1,000.5')
    expect(f.wrapper.text()).toContain(DECIMAL_INPUT_ERROR)
    expect(f.input.attributes('aria-invalid')).toBe('true')
    expect(f.wrapper.emitted('update:invalid')?.at(-1)).toEqual([true])

    await f.input.setValue('1000,5')
    expect(f.value()).toBe(1000.5)
    expect(f.wrapper.text()).not.toContain(DECIMAL_INPUT_ERROR)
    expect(f.input.attributes('aria-invalid')).toBeUndefined()
    expect(f.wrapper.emitted('update:invalid')?.at(-1)).toEqual([false])
  })

  it('uses the highest value for a larger number, and says so', async () => {
    const f = field({ max: 60 })
    await f.input.setValue('70')
    expect(f.value()).toBe(60)
    expect(f.wrapper.text()).toContain('The highest value is 60.')
    await f.input.trigger('blur')
    expect(f.shown()).toBe('60')
  })

  it('refuses a number below the lowest value', async () => {
    const f = field({ min: 1 })
    await f.input.setValue('0')
    expect(f.value()).toBeNull()
    expect(f.wrapper.text()).toContain('Enter a number of 1 or more.')
  })

  it('steps with the arrow keys within its limits', async () => {
    const f = field({ step: 0.1, min: 0, max: 0.3 })
    for (const expected of [0.1, 0.2, 0.3, 0.3]) {
      await f.input.trigger('keydown', { key: 'ArrowUp' })
      expect(f.value()).toBe(expected)
    }
    await f.input.trigger('keydown', { key: 'ArrowDown' })
    expect(f.value()).toBe(0.2)
  })

  describe('lazy, for a stored value', () => {
    it('reports once, on Enter or when the field is left', async () => {
      const f = field({ lazy: true, modelValue: 30 })
      await f.input.setValue('4')
      await f.input.setValue('41,5')
      expect(f.wrapper.emitted('update:modelValue')).toBeUndefined()
      await f.input.trigger('keydown', { key: 'Enter' })
      await f.input.trigger('blur')
      expect(f.wrapper.emitted('update:modelValue')).toEqual([[41.5]])
    })

    it('never replaces the value by unusable text; an emptied field clears it', async () => {
      const f = field({ lazy: true, modelValue: 30 })
      await f.input.setValue('abc')
      await f.input.trigger('blur')
      expect(f.wrapper.emitted('update:modelValue')).toBeUndefined()
      expect(f.wrapper.text()).toContain(DECIMAL_INPUT_ERROR)
      await f.input.setValue('')
      await f.input.trigger('blur')
      expect(f.wrapper.emitted('update:modelValue')).toEqual([[null]])
    })

    it('reports what was typed when the field goes away before it is left', async () => {
      const save = vi.fn()
      const f = field({ lazy: true, modelValue: 30, 'onUpdate:modelValue': save })
      await f.input.setValue('31')
      f.wrapper.unmount()
      expect(save.mock.calls).toEqual([[31]])
    })
  })
})
