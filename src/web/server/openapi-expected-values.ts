/**
 * The optional expected values of a save in the API description: every write
 * of `EXPECTED_VALUES_ARGS` is listed, with that argument and its 409.
 */
import { z } from 'zod'

import { EXPECTED_VALUES_ARGS, type GuardedWrite } from '../../shared/api/schemas/expected-values'
import { PanelUpdateSchema } from '../../shared/api/schemas/panels'
import { AUTO_ROUTE_ARG_SCHEMAS } from './auto-route-schemas'
import {
  dispatcherMethodOperation,
  toOpenApiJsonSchema,
  type JsonSchema,
  type OpenApiPathItem
} from './routes/openapi-utils'

/** Writes that have no description of their own. */
const SUMMARIES: Partial<Record<GuardedWrite, string>> = {
  'case-metadata:upsert': 'Update status, sex, notes, age or date of birth of a case',
  'case-metadata:updateCohort': 'Rename or describe a group of cases',
  'case-metadata:deleteCohort': 'Delete a group of cases',
  'case-metadata:setCohorts': 'Replace the groups of a case',
  'case-metadata:assignHpoTerm': 'Add an HPO term to a case, or change its status',
  'case-metadata:removeHpoTerm': 'Remove an HPO term from a case',
  'case-metadata:upsertDataInfo': 'Update how the data of a case was made and filtered',
  'case-metadata:upsertExternalId': 'Set an external ID of a case',
  'case-metadata:deleteExternalId': 'Delete an external ID of a case',
  'panels:update': 'Update a gene panel, with or without its genes',
  'panels:delete': 'Delete a gene panel',
  'panels:setGenes': 'Replace the genes of a panel',
  'gene-lists:delete': 'Delete a gene list',
  'presets:update': 'Update a filter preset or a ranking',
  'presets:delete': 'Delete a filter preset or a ranking',
  'analysis-groups:update': 'Update a family, with or without its members',
  'analysis-groups:delete': 'Delete a family'
}

const REFUSED = {
  description:
    'Another user is signed in (code OTHER_USER), or another value is stored than the expected ones (code STORED_VALUE_CHANGED): nothing was written'
}

interface Operation {
  post: {
    requestBody: { content: { 'application/json': { schema: { properties: JsonSchema } } } }
    responses: Record<string, unknown>
  }
}

const argumentsOf = (write: GuardedWrite): z.ZodType =>
  write === 'panels:update' ? z.tuple([PanelUpdateSchema]) : AUTO_ROUTE_ARG_SCHEMAS[write]

function operationOf(write: GuardedWrite, documented: OpenApiPathItem | undefined): Operation {
  const operation =
    documented ??
    dispatcherMethodOperation({
      tag: write.split(':')[0],
      summary: SUMMARIES[write] ?? write,
      body: z.object({ args: argumentsOf(write) })
    })
  return structuredClone(operation) as unknown as Operation
}

function withExpectedArgument(write: GuardedWrite, documented?: OpenApiPathItem): OpenApiPathItem {
  const operation = operationOf(write, documented)
  const { properties } = operation.post.requestBody.content['application/json'].schema
  const args = properties.args as JsonSchema
  const { at, schema } = EXPECTED_VALUES_ARGS[write]
  const others = args['x-varlens-prefixItems'] as JsonSchema[]
  const all = [...others, toOpenApiJsonSchema(schema, 'input')]
  properties.args = {
    ...args,
    minItems: args.minItems ?? others.length,
    maxItems: at + 1,
    items: { anyOf: all },
    'x-varlens-prefixItems': all
  }
  operation.post.responses = { ...operation.post.responses, 409: REFUSED }
  return operation as unknown as OpenApiPathItem
}

export function withExpectedValues(
  paths: Record<string, OpenApiPathItem>
): Record<string, OpenApiPathItem> {
  const writes = Object.keys(EXPECTED_VALUES_ARGS) as GuardedWrite[]
  return {
    ...paths,
    ...Object.fromEntries(
      writes.map((write) => {
        const path = `/api/${write.replace(':', '/')}`
        return [path, withExpectedArgument(write, paths[path])]
      })
    )
  }
}
