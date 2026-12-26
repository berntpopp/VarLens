/** What a mocked `window.api` answers to a save with expected values: the storage layer's own comparison. */
import { StoredValueChangedError } from '../../../src/main/database/errors'
import { toSerializableError } from '../../../src/main/ipc/serializable-error'
import { assertExpectedValues } from '../../../src/main/storage/expected-values'
import type { SerializableError } from '../../../src/shared/types/errors'
import type { ExpectedValues } from '../../../src/shared/types/expected-values'

/** The refusal of a save, or null when it may write. `stored` null: the record is gone. */
export function refusalOf(
  expected: ExpectedValues | undefined,
  stored: object | null,
  next: object = {}
): SerializableError | null {
  try {
    if (expected !== undefined && stored === null) {
      throw new StoredValueChangedError({ stored: null, changed: Object.keys(expected) })
    }
    assertExpectedValues(expected, { ...stored }, next)
    return null
  } catch (error) {
    return toSerializableError(error)
  }
}
