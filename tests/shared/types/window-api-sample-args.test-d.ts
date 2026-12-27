import { describe, expectTypeOf, it } from 'vitest'
import { WINDOW_API_SAMPLE_ARGS, type WindowApiSampleArgs } from './window-api-sample-args'

// Importing the table puts it in the `contract-typecheck` project, where a
// method or optional parameter missing from it is a compile error.
describe('window.api sample arguments', () => {
  it('lists every method with every parameter', () => {
    expectTypeOf(WINDOW_API_SAMPLE_ARGS).toEqualTypeOf<WindowApiSampleArgs>()
    expectTypeOf<WindowApiSampleArgs['vep']['fetch']['length']>().toEqualTypeOf<5>()
  })
})
