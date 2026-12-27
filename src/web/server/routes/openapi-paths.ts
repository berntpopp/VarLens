import { PAGE_USER_HEADER } from '../../../shared/types/page-user'
import type { OpenApiDocument, OpenApiPathItem } from './openapi-utils'
import { withExpectedValues } from '../openapi-expected-values'
import { buildAnalysisGroupOpenApiPaths } from './openapi-paths/analysis-groups'
import { buildAnnotationOpenApiPaths } from './openapi-paths/annotations'
import { buildAuthOpenApiPaths } from './openapi-paths/auth'
import { buildBatchImportOpenApiPaths } from './openapi-paths/batch-import'
import { buildCaseCommentOpenApiPaths } from './openapi-paths/case-comments'
import { buildCaseMetadataOpenApiPaths } from './openapi-paths/case-metadata'
import { buildCaseMetricOpenApiPaths } from './openapi-paths/case-metrics'
import { buildCaseOpenApiPaths } from './openapi-paths/cases'
import { buildCohortOpenApiPaths } from './openapi-paths/cohort'
import { buildDatabaseOpenApiPaths } from './openapi-paths/database'
import { buildExportOpenApiPaths } from './openapi-paths/export'
import { buildGeneListOpenApiPaths } from './openapi-paths/gene-lists'
import { buildImportOpenApiPaths } from './openapi-paths/import'
import { buildRegionFileOpenApiPaths } from './openapi-paths/region-files'
import { buildTagsOpenApiPaths } from './openapi-paths/tags'
import { buildTranscriptOpenApiPaths } from './openapi-paths/transcripts'
import { buildVariantOpenApiPaths } from './openapi-paths/variants'
import { buildReferenceOpenApiPaths } from './openapi-reference-paths'

const PAGE_USER_PARAMETER = {
  name: PAGE_USER_HEADER,
  in: 'header',
  required: false,
  schema: { type: 'string' },
  description:
    'Id of the user the calling page was loaded for. If another user is signed in by now, the request is refused with 409 (code OTHER_USER) and nothing is read or saved. Without the header there is no such check. Every answer names the signed-in user in the same header.'
}

interface Operation {
  security?: unknown[]
  parameters?: unknown[]
  responses: Record<string, unknown>
}

/** `security/page-user.ts` applies to every operation that needs a session. */
function withPageUser(paths: Record<string, OpenApiPathItem>): Record<string, OpenApiPathItem> {
  const documented = (operation: Operation): Operation =>
    operation.security?.length === 0
      ? operation
      : {
          ...operation,
          parameters: [...(operation.parameters ?? []), PAGE_USER_PARAMETER],
          responses: { 409: { description: 'Another user is signed in' }, ...operation.responses }
        }
  return Object.fromEntries(
    Object.entries(paths).map(([path, item]) => [
      path,
      Object.fromEntries(
        Object.entries(item).map(([verb, operation]) => [verb, documented(operation as Operation)])
      )
    ])
  )
}

export function appendDocumentedDispatcherPaths(document: OpenApiDocument): OpenApiDocument {
  return {
    ...document,
    paths: withPageUser(
      withExpectedValues({
        ...document.paths,
        ...buildAuthOpenApiPaths(),
        ...buildAnnotationOpenApiPaths(),
        ...buildAnalysisGroupOpenApiPaths(),
        ...buildBatchImportOpenApiPaths(),
        ...buildCaseOpenApiPaths(),
        ...buildCaseCommentOpenApiPaths(),
        ...buildCaseMetadataOpenApiPaths(),
        ...buildCaseMetricOpenApiPaths(),
        ...buildCohortOpenApiPaths(),
        ...buildDatabaseOpenApiPaths(),
        ...buildExportOpenApiPaths(),
        ...buildGeneListOpenApiPaths(),
        ...buildImportOpenApiPaths(),
        ...buildReferenceOpenApiPaths(),
        ...buildRegionFileOpenApiPaths(),
        ...buildTagsOpenApiPaths(),
        ...buildTranscriptOpenApiPaths(),
        ...buildVariantOpenApiPaths()
      })
    )
  }
}

export function buildDocumentedDispatcherPathSet(): Set<string> {
  return new Set(Object.keys(appendDocumentedDispatcherPaths({ paths: {} }).paths ?? {}))
}
