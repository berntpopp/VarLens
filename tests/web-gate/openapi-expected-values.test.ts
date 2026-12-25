import { describe, expect, it } from 'vitest'

import {
  EXPECTED_VALUES_ARGS,
  type GuardedWrite
} from '../../src/shared/api/schemas/expected-values'
import { appendDocumentedDispatcherPaths } from '../../src/web/server/routes/openapi-paths'

interface Schema {
  description?: string
  properties?: Record<string, Schema>
  additionalProperties?: Schema
  minItems?: number
  maxItems?: number
  'x-varlens-prefixItems'?: Schema[]
}
interface Operation {
  summary: string
  requestBody: { content: { 'application/json': { schema: Schema } } }
  responses: Record<string, { description: string }>
}

const paths = appendDocumentedDispatcherPaths({}).paths as Record<string, { post: Operation }>

describe('expected values in the API description', () => {
  it.each(Object.keys(EXPECTED_VALUES_ARGS) as GuardedWrite[])('%s', (write) => {
    const { post } = paths[`/api/${write.replace(':', '/')}`]
    const args = post.requestBody.content['application/json'].schema.properties!.args
    const { at } = EXPECTED_VALUES_ARGS[write]
    const documented = args['x-varlens-prefixItems']!

    expect(post.summary).not.toBe(write)
    expect(documented).toHaveLength(at + 1)
    expect(documented[at].description).toContain('STORED_VALUE_CHANGED')
    const fields = documented[at].properties ?? documented[at].additionalProperties?.properties
    expect(Object.keys(fields!)).not.toHaveLength(0)
    // Optional: clients that do not know it keep working.
    expect(args.minItems).toBeLessThanOrEqual(at)
    expect(args.maxItems).toBe(at + 1)
    expect(post.responses[409].description).toContain('STORED_VALUE_CHANGED')
  })
})
