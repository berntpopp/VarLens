import type { StorageReadExecutor, StorageReadTask } from '../read-executor'
import { prewarmHpoIndex } from '../../services/phenotype/hpo-similarity-db'
import { PostgresHpoWorkerClient } from './postgres-hpo-worker-client'
import type { PostgresAuditLogRepository } from './PostgresAuditLogRepository'
import type { PostgresAvailableBuildsRepository } from './PostgresAvailableBuildsRepository'
import type { PostgresBuildReviewRepository } from './PostgresBuildReviewRepository'
import type { PostgresAnalysisGroupsRepository } from './PostgresAnalysisGroupsRepository'
import type { PostgresAnnotationsRepository } from './PostgresAnnotationsRepository'
import type { PostgresCaseMetadataRepository } from './PostgresCaseMetadataRepository'
import type { PostgresCasesQueryRepository } from './PostgresCasesQueryRepository'
import type { PostgresCohortRepository } from './PostgresCohortRepository'
import type { PostgresCommentsMetricsRepository } from './PostgresCommentsMetricsRepository'
import type { PostgresExportRepository } from './PostgresExportRepository'
import type { PostgresFilterPresetsRepository } from './PostgresFilterPresetsRepository'
import type { PostgresOverviewRepository } from './PostgresOverviewRepository'
import type { PostgresPanelIntervalResolver } from './postgres-panel-interval-resolver'
import type { PostgresPanelsRepository } from './PostgresPanelsRepository'
import type { PostgresShortlistService } from './PostgresShortlistService'
import type { PostgresTagsRepository } from './PostgresTagsRepository'
import type { PostgresTranscriptsRepository } from './PostgresTranscriptsRepository'
import type { PostgresVariantReadRepository } from './PostgresVariantReadRepository'

interface PostgresReadExecutorRepositories {
  casesQuery: Pick<PostgresCasesQueryRepository, 'queryCases'>
  availableBuilds: Pick<PostgresAvailableBuildsRepository, 'getAvailableGenomeBuilds'>
  buildReviews: Pick<PostgresBuildReviewRepository, 'listBuildReviews'>
  overview: Pick<PostgresOverviewRepository, 'getOverview'>
  export: Pick<PostgresExportRepository, 'streamVariantExportRows'>
  cohort: Pick<
    PostgresCohortRepository,
    | 'queryVariants'
    | 'queryVariantsWithStaleness'
    | 'getSummary'
    | 'getSummaryStatus'
    | 'getColumnMeta'
    | 'getCarriers'
    | 'getGeneBurden'
    | 'streamCohortRows'
  >
  tags: Pick<PostgresTagsRepository, 'listTags' | 'getTagUsageCount' | 'getVariantTags'>
  annotations: Pick<
    PostgresAnnotationsRepository,
    'getGlobalAnnotation' | 'getPerCaseAnnotation' | 'getAnnotationsForVariant' | 'getBatch'
  >
  commentsMetrics: Pick<
    PostgresCommentsMetricsRepository,
    'listCaseComments' | 'listMetricDefinitions' | 'listCaseMetrics'
  >
  panels: Pick<
    PostgresPanelsRepository,
    | 'listPanels'
    | 'getPanel'
    | 'getGenes'
    | 'getActivePanelsForCase'
    | 'listGeneLists'
    | 'getGeneListGenes'
    | 'listRegionFiles'
  >
  panelStatus: Pick<PostgresPanelIntervalResolver, 'getResolutionStatus'>
  filterPresets: Pick<PostgresFilterPresetsRepository, 'listPresets'>
  shortlist: Pick<PostgresShortlistService, 'getShortlist'>
  analysisGroups: Pick<
    PostgresAnalysisGroupsRepository,
    'listGroups' | 'getGroupWithMembers' | 'getGroupForCase'
  >
  audit: Pick<PostgresAuditLogRepository, 'getByEntityKey' | 'query'>
  transcripts: Pick<PostgresTranscriptsRepository, 'list'>
  caseMetadata: Pick<
    PostgresCaseMetadataRepository,
    | 'getCaseMetadata'
    | 'listCohortGroups'
    | 'getCohortGroupByName'
    | 'getCaseCohorts'
    | 'getCaseHpoTerms'
    | 'getPhenotypeProfiles'
    | 'getCaseDataInfo'
    | 'listCaseExternalIds'
    | 'getDistinctHpoTerms'
    | 'getDistinctPlatforms'
    | 'getDistinctExternalIdTypes'
    | 'getFullCaseMetadata'
  >
  variants: Pick<
    PostgresVariantReadRepository,
    | 'getVariantTypeCounts'
    | 'getVariantTypesPresent'
    | 'getGeneSymbols'
    | 'searchVariants'
    | 'queryVariants'
    | 'getFilterOptions'
    | 'getColumnMeta'
  >
}

export class PostgresReadExecutor implements StorageReadExecutor {
  private readonly hpoWorker: PostgresHpoWorkerClient

  constructor(
    private readonly repositories: PostgresReadExecutorRepositories,
    hpoWorker?: PostgresHpoWorkerClient
  ) {
    this.hpoWorker = hpoWorker ?? new PostgresHpoWorkerClient()
  }

  getHpoWorker(): PostgresHpoWorkerClient {
    return this.hpoWorker
  }

  async close(): Promise<void> {
    await this.hpoWorker.destroy()
  }

  async execute(task: StorageReadTask): Promise<unknown> {
    switch (task.type) {
      case 'cases:query':
        return await this.repositories.casesQuery.queryCases(task.params[0])

      case 'cases:availableBuilds':
        return await this.repositories.availableBuilds.getAvailableGenomeBuilds()

      case 'cases:buildReviews':
        return await this.repositories.buildReviews.listBuildReviews()

      case 'case-metadata:get':
        return await this.repositories.caseMetadata.getCaseMetadata(task.params[0])

      case 'case-metadata:listCohorts':
        return await this.repositories.caseMetadata.listCohortGroups()

      case 'case-metadata:getCohortByName':
        return await this.repositories.caseMetadata.getCohortGroupByName(task.params[0])

      case 'case-metadata:getCaseCohorts':
        return await this.repositories.caseMetadata.getCaseCohorts(task.params[0])

      case 'case-metadata:getHpoTerms':
        return await this.repositories.caseMetadata.getCaseHpoTerms(task.params[0])

      case 'case-metadata:getDataInfo':
        return await this.repositories.caseMetadata.getCaseDataInfo(task.params[0])

      case 'case-metadata:listExternalIds':
        return await this.repositories.caseMetadata.listCaseExternalIds(task.params[0])

      case 'case-metadata:distinctHpoTerms':
        return await this.repositories.caseMetadata.getDistinctHpoTerms()

      case 'case-metadata:distinctPlatforms':
        return await this.repositories.caseMetadata.getDistinctPlatforms()

      case 'case-metadata:distinctExternalIdTypes':
        return await this.repositories.caseMetadata.getDistinctExternalIdTypes()

      case 'case-metadata:getFullMetadata':
        return await this.repositories.caseMetadata.getFullCaseMetadata(task.params[0])

      case 'variants:typeCounts':
        return await this.repositories.variants.getVariantTypeCounts(task.params[0])

      case 'variants:typesPresent':
        return await this.repositories.variants.getVariantTypesPresent(task.params[0])

      case 'variants:geneSymbols':
        return await this.repositories.variants.getGeneSymbols(
          task.params[0],
          task.params[1],
          task.params[2]
        )

      case 'variants:search':
        return await this.repositories.variants.searchVariants(
          task.params[0],
          task.params[1],
          task.params[2]
        )

      case 'variants:query':
        return await this.repositories.variants.queryVariants(...task.params)

      case 'variants:filterOptions':
        return await this.repositories.variants.getFilterOptions(task.params[0])

      case 'variants:shortlist':
        return await this.repositories.shortlist.getShortlist(task.params[0])

      case 'hpo:prewarm':
        // shortcut: warms both worker and main-thread HPO indexes (~2x 145 MB), remove once PostgresShortlistService scores in the worker
        prewarmHpoIndex()
        return await this.hpoWorker.prewarm()

      case 'hpo:caseScores':
        return await this.hpoWorker.scoreAllGenes(task.params[0])

      case 'hpo:explainGene': {
        const caseTerms = (await this.repositories.caseMetadata.getCaseHpoTerms(
          task.params[0]
        )) as Array<{
          hpo_id: string
          excluded: unknown
          key: unknown
        }>
        return await this.hpoWorker.explainGene(caseTerms, task.params[1])
      }

      case 'phenotype:profiles':
        return await this.repositories.caseMetadata.getPhenotypeProfiles(task.params[0])

      case 'variants:columnMeta':
        return await this.repositories.variants.getColumnMeta(task.params[0], task.params[1])

      case 'cohort:query':
        return await this.repositories.cohort.queryVariantsWithStaleness(task.params[0])

      case 'cohort:summary':
        return await this.repositories.cohort.getSummary()

      case 'cohort:summaryStatus':
        return await this.repositories.cohort.getSummaryStatus()

      case 'cohort:columnMeta':
        return await this.repositories.cohort.getColumnMeta()

      case 'cohort:carriers':
        return await this.repositories.cohort.getCarriers(...task.params)

      case 'cohort:geneBurden':
        return await this.repositories.cohort.getGeneBurden()

      case 'database:overview':
        return await this.repositories.overview.getOverview()

      case 'export:variants':
        return this.repositories.export.streamVariantExportRows(task.params[0])

      case 'export:cohort':
        return this.repositories.cohort.streamCohortRows(task.params[0])

      case 'tags:list':
        return await this.repositories.tags.listTags()

      case 'tags:getUsageCount':
        return await this.repositories.tags.getTagUsageCount(task.params[0])

      case 'tags:getVariantTags':
        return await this.repositories.tags.getVariantTags(task.params[0], task.params[1])

      case 'annotations:getGlobal':
        return await this.repositories.annotations.getGlobalAnnotation(
          task.params[0].chr,
          task.params[0].pos,
          task.params[0].ref,
          task.params[0].alt,
          task.params[0].genome_build
        )

      case 'annotations:getPerCase':
        return await this.repositories.annotations.getPerCaseAnnotation(
          task.params[0],
          task.params[1]
        )

      case 'annotations:getForVariant':
        return await this.repositories.annotations.getAnnotationsForVariant(
          task.params[0],
          task.params[1].chr,
          task.params[1].pos,
          task.params[1].ref,
          task.params[1].alt
        )

      case 'annotations:batchGet':
        return await this.repositories.annotations.getBatch(
          task.params[0],
          task.params[1],
          task.params[2] ?? null
        )

      case 'case-comments:list':
        return await this.repositories.commentsMetrics.listCaseComments(task.params[0])

      case 'case-metrics:listDefinitions':
        return await this.repositories.commentsMetrics.listMetricDefinitions()

      case 'case-metrics:listForCase':
        return await this.repositories.commentsMetrics.listCaseMetrics(task.params[0])

      case 'panels:list':
        return await this.repositories.panels.listPanels()

      case 'panels:get':
        return await this.repositories.panels.getPanel(task.params[0])

      case 'panels:getGenes':
        return await this.repositories.panels.getGenes(task.params[0])

      case 'panels:activeForCase':
        return await this.repositories.panels.getActivePanelsForCase(task.params[0])

      case 'panels:resolutionStatus':
        return await this.repositories.panelStatus.getResolutionStatus(task.params[0])

      case 'gene-lists:list':
        return await this.repositories.panels.listGeneLists()

      case 'gene-lists:getGenes':
        return await this.repositories.panels.getGeneListGenes(task.params[0])

      case 'region-files:list':
        return await this.repositories.panels.listRegionFiles()

      case 'presets:list':
        return await this.repositories.filterPresets.listPresets()

      case 'analysis-groups:list':
        return await this.repositories.analysisGroups.listGroups()

      case 'analysis-groups:get':
        return await this.repositories.analysisGroups.getGroupWithMembers(task.params[0])

      case 'analysis-groups:getForCase':
        return await this.repositories.analysisGroups.getGroupForCase(task.params[0])

      case 'audit:getByEntity':
        return task.params[1] !== undefined
          ? await this.repositories.audit.getByEntityKey(task.params[0], task.params[1])
          : await this.repositories.audit.getByEntityKey(task.params[0])

      case 'audit:query':
        return await this.repositories.audit.query(task.params[0])

      case 'transcripts:list':
        return await this.repositories.transcripts.list(task.params[0])
    }

    const _exhaustive: never = task
    throw new Error(`Unhandled read task: ${JSON.stringify(_exhaustive)}`)
  }
}
