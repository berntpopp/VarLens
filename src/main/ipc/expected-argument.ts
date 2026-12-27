import type { z } from 'zod'

import { EXPECTED_VALUES_ARGS, type GuardedWrite } from '../../shared/api/schemas/expected-values'
import type { ExpectedValues, ExpectedValuesByVariant } from '../../shared/types/expected-values'
import { InvalidParametersError } from './errors'

const BATCH = 'annotations:batchUpsertPerCase'
type SingleWrite = Exclude<GuardedWrite, typeof BATCH>

const SINGLE_WRITES = Object.keys(EXPECTED_VALUES_ARGS).filter(
  (write): write is SingleWrite => write !== BATCH
)

function parse(write: GuardedWrite, value: unknown): unknown {
  const schema: z.ZodType = EXPECTED_VALUES_ARGS[write].schema
  const parsed = schema.safeParse(value)
  if (!parsed.success) {
    throw new InvalidParametersError(`Invalid expected values of ${write}: ${parsed.error.message}`)
  }
  return parsed.data
}

/**
 * The optional expected values of a save, for its storage task; undefined where there are none.
 * JSON has no `undefined`, so `null` for the whole argument means that it was left out.
 */
export function expectedArgument(write: SingleWrite, value: unknown): ExpectedValues | undefined {
  if (value === undefined || value === null) return undefined
  return parse(write, value) as ExpectedValues
}

export function expectedByVariantArgument(value: unknown): ExpectedValuesByVariant | undefined {
  if (value === undefined || value === null) return undefined
  return parse(BATCH, value) as ExpectedValuesByVariant
}

/** Takes the expected values out of the arguments of a call: they are no parameter of the write. */
export function splitExpectedArgument(
  type: string,
  args: readonly unknown[]
): { args: unknown[]; expected: ExpectedValues | undefined } {
  const write = SINGLE_WRITES.find((single) => single === type)
  if (write === undefined) return { args: [...args], expected: undefined }
  const { at } = EXPECTED_VALUES_ARGS[write]
  return {
    args: args.filter((_, index) => index !== at),
    expected: expectedArgument(write, args[at])
  }
}
