import type { Pool } from 'pg'

import type { StorageWriteExecutor } from '../write-executor'
import { GuardedPostgresWriteExecutor } from './GuardedPostgresWriteExecutor'
import { PostgresAnalysisGroupsRepository } from './PostgresAnalysisGroupsRepository'
import { PostgresAnnotationsRepository } from './PostgresAnnotationsRepository'
import { PostgresAuditLogRepository } from './PostgresAuditLogRepository'
import { PostgresBuildReviewRepository } from './PostgresBuildReviewRepository'
import { PostgresCaseLifecycleRepository } from './PostgresCaseLifecycleRepository'
import { PostgresCaseMetadataRepository } from './PostgresCaseMetadataRepository'
import { PostgresCommentsMetricsRepository } from './PostgresCommentsMetricsRepository'
import { PostgresFilterPresetsRepository } from './PostgresFilterPresetsRepository'
import { PostgresPanelsRepository } from './PostgresPanelsRepository'
import { PostgresTagsRepository } from './PostgresTagsRepository'
import { PostgresTranscriptsRepository } from './PostgresTranscriptsRepository'
import { PostgresWriteExecutor } from './PostgresWriteExecutor'

/** All writes of a workspace; those with expected values compare and write in one transaction. */
export function createPostgresWriteExecutor(pool: Pool, schema: string): StorageWriteExecutor {
  return new GuardedPostgresWriteExecutor(
    pool,
    schema,
    (on) =>
      new PostgresWriteExecutor(
        new PostgresCaseMetadataRepository(on, schema),
        new PostgresCaseLifecycleRepository(on, schema),
        {
          tags: new PostgresTagsRepository(on, schema),
          annotations: new PostgresAnnotationsRepository(on, schema),
          commentsMetrics: new PostgresCommentsMetricsRepository(on, schema),
          panels: new PostgresPanelsRepository(on, schema),
          filterPresets: new PostgresFilterPresetsRepository(on, schema),
          analysisGroups: new PostgresAnalysisGroupsRepository(on, schema),
          audit: new PostgresAuditLogRepository(on, schema),
          buildReviews: new PostgresBuildReviewRepository(on, schema),
          transcripts: new PostgresTranscriptsRepository(on, schema)
        }
      )
  )
}
