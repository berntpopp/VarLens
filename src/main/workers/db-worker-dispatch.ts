/**
 * db-worker-dispatch — pure task dispatcher extracted from db-worker.ts.
 *
 * Contains the switch-based dispatch logic. All external dependencies
 * (db, repos, geneRefDb) are injected via DispatchDependencies so the
 * module is independently testable without worker-thread infrastructure.
 */

import type { Repositories } from '../database/createRepositories'
import type { GeneReferenceDb } from '../database/GeneReferenceDb'
import type { Database as DatabaseType } from 'better-sqlite3-multiple-ciphers'
import type { DbTask } from '../../shared/types/db-task'
import { runSessionRead, type SessionRead, type SessionReadArgs } from '../database/session-reads'
import { AssociationDataBuilder } from '../database/AssociationDataBuilder'
import type { VariantFilters } from '../statistics/types'
import type { VariantFilter } from '../database/types'
import { convertBigInts } from '../utils/convertBigInts'
import { toTransportableWorkerError } from '../database/worker-error-codec'
import { threadId, type MessagePort } from 'worker_threads'
import { sendBatches } from '../statistics/batch-port'
import {
  explainCaseGene,
  prewarmHpoIndex,
  scoreAllGenes
} from '../services/phenotype/hpo-similarity-db'
import type { HpoProfileTerm } from '../../shared/types/hpo-profile'
import {
  resolvePanelIntervalsInPlace,
  type PanelAwareFilter
} from '../database/panel-interval-resolution'

// Re-exported for existing importers; the resolver lives in the database layer
// so the shortlist service can share it.
export { resolvePanelIntervalsInPlace, type PanelAwareFilter }

/** Dependencies injected by the caller (db-worker or tests) */
export interface DispatchDependencies {
  db: DatabaseType
  repos: Repositories
  geneRefDb: GeneReferenceDb | null
}

/**
 * Dispatch a single DbTask to the appropriate repository method.
 *
 * This is the pure logic extracted from db-worker.ts's `run()` function.
 * All state (db, repos, geneRefDb) is provided via deps.
 */
export function dispatchTask(deps: DispatchDependencies, task: DbTask): unknown {
  const { db, repos, geneRefDb } = deps
  const { type, params } = task

  try {
    switch (type) {
      case 'read':
        return runSessionRead(
          { db: { ...repos, database: db }, geneReference: () => geneRefDb },
          params[0] as SessionRead,
          params[1] as SessionReadArgs<SessionRead>
        )

      // ── Variants ──────────────────────────────────────────
      case 'variants:query': {
        const filter = params[0] as PanelAwareFilter & VariantFilter
        // Resolve panel intervals off the main thread (no-op when gene ref DB unavailable)
        if ((filter.active_panel_ids?.length ?? 0) > 0) {
          resolvePanelIntervalsInPlace(filter, repos, geneRefDb, filter.case_id)
        }
        return repos.variants.getVariants(
          filter,
          params[1] as number,
          params[2] as number,
          params[3] as Parameters<typeof repos.variants.getVariants>[3],
          params[4] as boolean | undefined,
          params[5] as boolean | undefined
        )
      }

      case 'variants:exportCount': {
        // Export pre-count (can be a full-case count(*) at WGS scale) — kept
        // off the Electron main thread like every other variant read.
        const filter = params[0] as PanelAwareFilter & VariantFilter
        if ((filter.active_panel_ids?.length ?? 0) > 0) {
          resolvePanelIntervalsInPlace(filter, repos, geneRefDb, filter.case_id)
        }
        return repos.variants.getExportCount(filter)
      }

      case 'variants:filterOptions':
        return repos.variants.getFilterOptions(params[0] as number)

      case 'variants:search':
        return repos.variants.searchVariants(
          params[0] as number,
          params[1] as string,
          params[2] as number
        )

      case 'variants:geneSymbols':
        return repos.variants.getGeneSymbols(
          params[0] as number,
          params[1] as string,
          params[2] as number
        )

      case 'variants:typeCounts':
        return repos.variants.getVariantTypeCounts(params[0] as number)

      case 'variants:columnMeta':
        return repos.variants.getColumnMeta(
          params[0] as Parameters<typeof repos.variants.getColumnMeta>[0],
          params[1] as string
        )

      case 'variants:typesPresent':
        // Set instances cannot cross the worker-thread structured-clone
        // boundary (they arrive as empty objects on the other side), so
        // serialize to a plain array here. The handler in variants-logic.ts
        // calls Array.from() on the direct path; the pool path already
        // returns an array so the handler just forwards it.
        return Array.from(
          repos.variants.getVariantTypesPresent(
            params[0] as Parameters<typeof repos.variants.getVariantTypesPresent>[0]
          )
        )

      case 'variants:shortlist':
        return repos.shortlistService.getShortlist(
          params[0] as Parameters<typeof repos.shortlistService.getShortlist>[0],
          () => geneRefDb
        )

      // ── Cohort ────────────────────────────────────────────
      case 'cohort:variants': {
        const cohortParams = params[0] as PanelAwareFilter &
          Parameters<typeof repos.cohort.getCohortVariants>[0]
        // Resolve panel intervals off the main thread (cohort mode: no specific case)
        if ((cohortParams.active_panel_ids?.length ?? 0) > 0) {
          resolvePanelIntervalsInPlace(cohortParams, repos, geneRefDb)
        }
        return repos.cohort.getCohortVariants(cohortParams)
      }

      case 'cohort:columnMeta':
        return repos.cohort.getColumnMeta()

      case 'cohort:summary':
        return repos.cohort.getCohortSummary()

      case 'cohort:carriers':
        return repos.cohort.getCarriers(params[0] as Parameters<typeof repos.cohort.getCarriers>[0])

      case 'cohort:geneBurden':
        return repos.cohort.getGeneBurden()

      case 'cohort:summaryStatus':
        return repos.cohortSummary.getStatus()

      // ── Cases ─────────────────────────────────────────────
      case 'cases:list':
        return repos.cases.getAllCases()

      case 'cases:query':
        return repos.cases.queryCases(params[0] as Parameters<typeof repos.cases.queryCases>[0])

      case 'cases:availableBuilds':
        return repos.cases.getAvailableGenomeBuilds()

      // ── Annotations ───────────────────────────────────────
      case 'annotations:getGlobal':
        return repos.annotations.getGlobalAnnotation(
          params[0] as string,
          params[1] as number,
          params[2] as string,
          params[3] as string,
          params[4] as string
        )

      case 'annotations:getPerCase':
        return repos.annotations.getPerCaseAnnotation(params[0] as number, params[1] as number)

      case 'annotations:getForVariant':
        return repos.annotations.getAnnotationsForVariant(
          params[0] as number,
          params[1] as string,
          params[2] as number,
          params[3] as string,
          params[4] as string
        )

      case 'annotations:batchGet':
        return repos.annotations.getBatch(
          params[0] as number | null,
          params[1] as Array<{ chr: string; pos: number; ref: string; alt: string }>,
          (params[2] as string | null | undefined) ?? null
        )

      // ── Case Metadata ────────────────────────────────────
      case 'case-metadata:get':
        return repos.metadata.getCaseMetadata(params[0] as number)

      case 'case-metadata:listCohorts':
        return repos.metadata.listCohortGroups()

      case 'case-metadata:getCohortByName':
        return repos.metadata.getCohortGroupByName(params[0] as string)

      case 'case-metadata:getCaseCohorts':
        return repos.metadata.getCaseCohorts(params[0] as number)

      case 'case-metadata:getHpoTerms':
        return repos.metadata.getCaseHpoTerms(params[0] as number)

      case 'case-metadata:getDataInfo':
        return repos.metadata.getCaseDataInfo(params[0] as number)

      case 'case-metadata:listExternalIds':
        return repos.metadata.listCaseExternalIds(params[0] as number)

      case 'case-metadata:distinctPlatforms':
        return repos.metadata.getDistinctPlatforms()

      case 'case-metadata:distinctExternalIdTypes':
        return repos.metadata.getDistinctExternalIdTypes()

      case 'case-metadata:distinctHpoTerms':
        return repos.metadata.getDistinctHpoTerms()

      case 'case-metadata:getFullMetadata':
        return repos.metadata.getFullCaseMetadata(params[0] as number)

      // ── Association analysis ─────────────────────────────
      case 'association:build': {
        const batches = new AssociationDataBuilder(db).batches(
          params[0] as number[],
          params[1] as number[],
          params[2] as VariantFilters,
          params[3] as string[]
        )
        // The other tasks throw inside this `try`; this one goes on after it.
        return sendBatches(batches, params[4] as MessagePort).catch((error: unknown) => {
          throw toTransportableWorkerError(error)
        })
      }

      // ── Tags ──────────────────────────────────────────────
      case 'tags:list':
        return repos.tags.listTags()

      case 'tags:getVariantTags':
        return repos.tags.getVariantTags(
          params[0] as number, // caseId
          params[1] as number // variantId
        )

      case 'tags:getUsageCount':
        return repos.tags.getTagUsageCount(params[0] as number) // tagId

      // ── Transcripts ───────────────────────────────────────
      case 'transcripts:list':
        return repos.transcripts.getVariantTranscripts(params[0] as number) // variantId

      // ── Gene Lists ────────────────────────────────────────
      case 'gene-lists:list':
        return repos.geneLists.listGeneLists()

      case 'gene-lists:getGenes':
        return repos.geneLists.getGeneListGenes(params[0] as number) // geneListId

      // ── Panels ────────────────────────────────────────────
      case 'panels:list':
        return repos.panels.listPanels()

      case 'panels:get':
        return repos.panels.getPanel(params[0] as number)

      case 'panels:getGenes':
        return repos.panels.getGenes(params[0] as number)

      case 'panels:activeForCase':
        return repos.panels.getActivePanelsForCase(params[0] as number)

      // ── Region Files ──────────────────────────────────────
      case 'region-files:list':
        return repos.geneLists.listRegionFiles()

      // ── Database ──────────────────────────────────────────
      case 'database:overview': {
        const overview = repos.overview.getDatabaseOverview()
        return convertBigInts(overview)
      }

      case 'hpo:prewarm':
        prewarmHpoIndex()
        return threadId // lets tests check every scorer task lands on one worker

      case 'hpo:caseScores':
        return scoreAllGenes(params[0] as HpoProfileTerm[])

      case 'hpo:explainGene':
        return explainCaseGene(
          repos.metadata.getCaseHpoTerms(params[0] as number),
          params[1] as string
        )

      default:
        throw new Error(`Unknown db-worker task type: ${type}`)
    }
  } catch (error) {
    // Structured clone drops custom error classes; carry the class, `code`
    // and `userMessage` in `cause` so DbPool can restore typed errors.
    throw toTransportableWorkerError(error)
  }
}
