import { onMounted, onUnmounted, watch } from 'vue'
import type { Ref } from 'vue'
import type { SelectedCaseInput } from './useAppState'
import type { BatchResult, WindowAPI } from '../../../shared/types/api'
import type { Job } from '../../../shared/types/jobs'
import type { useImportStatusStore } from '../stores/importStatusStore'
import type AppDialogHostType from '../components/AppDialogHost.vue'
import { invalidateServerData } from '../queries/invalidation'
import { isActiveJob, useBackgroundJobs } from './useBackgroundJobs'
import { leaveUrlState } from './useUrlState'
import { useLiveDataSignal } from './useLiveDataSignal'
import { leadingTrailingThrottle } from '../utils/leadingTrailingThrottle'
import { openDatabaseCheck, useDatabaseStore } from '../stores/databaseStore'
import { useAuthStore } from '../stores/authStore'

/** At most one in-place refresh per interval while a batch keeps finishing files. */
export const LIVE_REFRESH_INTERVAL_MS = 1000

interface CaseListActions {
  refreshCases: () => Promise<unknown> | unknown
  /** Merge newly visible cases into the list without resetting it. */
  softRefreshCases?: () => Promise<unknown> | unknown
  selectCase: (caseId: number) => void
}

interface UseShellLifecycleOptions {
  api: WindowAPI | undefined
  currentDatabaseName: Ref<string>
  incrementDataGeneration: () => void
  resetForDatabaseSwitch: (options?: { keepView?: boolean }) => void
  clearMetadataCache: () => void
  selectCase: (input: SelectedCaseInput) => void
  caseListRef: Ref<CaseListActions | null>
  dialogHostRef: Ref<InstanceType<typeof AppDialogHostType> | null>
  importStore: ReturnType<typeof useImportStatusStore>
}

export function useShellLifecycle({
  api,
  currentDatabaseName,
  incrementDataGeneration,
  resetForDatabaseSwitch,
  clearMetadataCache,
  selectCase,
  caseListRef,
  dialogHostRef,
  importStore
}: UseShellLifecycleOptions) {
  let cleanupBatchImportComplete: (() => void) | null = null
  let cleanupBatchFileComplete: (() => void) | null = null
  let cleanupBatchJobFollower: (() => void) | null = null
  /** Runs this page started and already finished (their job event comes later). */
  const finishedOwnRuns = new Set<string>()
  /** Files done per followed job, to tell a finished file from other progress. */
  const followedJobProgress = new Map<string, number>()
  /** Batches that run now, with their last snapshot. */
  const runningBatches = new Map<string, Job>()
  const endedBatches = new Set<string>()
  const { notifyDataAdded } = useLiveDataSignal()

  // Cases become visible one by one during a batch. Refresh what is on screen
  // in place (case list, cohort view) without the full reload that the end of
  // the batch triggers, and never more often than once per interval.
  const liveRefresh = leadingTrailingThrottle(() => {
    notifyDataAdded()
    void caseListRef.value?.softRefreshCases?.()
  }, LIVE_REFRESH_INTERVAL_MS)

  // Another database: its ids belong to other cases. All state outside the
  // components is dropped at once (`sync`); the components that show the
  // contents of a database are keyed by it (App.vue) and start anew. The first
  // revision only reports the database that was open all along, so the view the
  // URL asked for (deep link / reload of `/cohort`) is kept.
  const database = useDatabaseStore()
  watch(
    () => database.revision,
    (_, before) => {
      const isStartup = before === 0
      if (isStartup && database.currentPath === null) return
      resetForDatabaseSwitch({ keepView: isStartup })
      if (isStartup) return
      clearMetadataCache()
      leaveUrlState()
      if (!importStore.isActive) importStore.reset()
    },
    { flush: 'sync' }
  )

  let announcedKey = database.databaseKey
  /** Also after encrypting the database or changing its password: the views stay then. */
  const handleDatabaseSwitched = (): void => {
    try {
      void useAuthStore().checkAccountsEnabled()
    } catch {
      // Pinia may be inactive in isolated unit tests.
    }
    const warning = database.openWarning
    const isSwitched = announcedKey !== database.databaseKey
    announcedKey = database.databaseKey
    if (!isSwitched) void invalidateServerData('data-changed') // reads meanwhile may have failed
    if (!isSwitched && warning === null) return
    const name = currentDatabaseName.value
    const text = isSwitched ? `Switched to ${name}` : `${name} is open`
    if (warning === null) dialogHostRef.value?.showSnackbar(text, 'success')
    else dialogHostRef.value?.showSnackbar(`${text}. ${warning}`, 'error')
  }
  /** Everything on screen that could not be loaded, without closing or resetting anything. */
  const handleDriveBack = async (): Promise<void> => {
    void invalidateServerData('data-changed')
    incrementDataGeneration()
    await caseListRef.value?.refreshCases()
  }
  // The startup "reopen last database" option (#575) switches without the picker's event.
  watch(
    () => useDatabaseStore().reopenedAtStartup,
    (reopened) => {
      if (reopened) handleDatabaseSwitched()
    }
  )

  const handleImportComplete = async (result: SelectedCaseInput): Promise<void> => {
    const isSameDatabase = openDatabaseCheck()
    void invalidateServerData('data-changed')
    incrementDataGeneration()
    await caseListRef.value?.refreshCases()
    if (!isSameDatabase()) return
    selectCase(result)
    caseListRef.value?.selectCase(result.caseId)
  }

  const handleBatchImportComplete = (): Promise<unknown> | unknown => {
    // The full refresh below supersedes any in-place refresh still pending.
    liveRefresh.cancel()
    void invalidateServerData('data-changed')
    incrementDataGeneration()
    return caseListRef.value?.refreshCases()
  }

  const registerBatchImportCompletionListener = (): (() => void) | null => {
    if (!api) return null

    return api.batchImport.onComplete((result) => {
      if (!importStore.isCurrentBatchRun(result.runId)) return
      const batchResult: BatchResult = {
        succeeded: result.succeeded,
        failed: result.failed,
        skipped: result.skipped,
        cancelled: result.cancelled,
        details: result.details
      }
      importStore.importComplete({
        ...batchResult,
        details: batchResult.details.map((d) => ({ ...d, caseName: d.caseName ?? d.fileName }))
      })
      // Consume ownership here, after accepting the event. ImportWizard uses
      // its own run ID, so listener order cannot suppress its terminal update.
      importStore.clearBatchRun(result.runId)
      // The job snapshot may already have reloaded for this run (see below).
      if (finishedOwnRuns.has(result.runId)) return
      finishedOwnRuns.add(result.runId)
      void handleBatchImportComplete()
    })
  }

  // An import this page did not start: the page was reloaded while it ran
  // (the job goes on in the background), or another window or user started it.
  // Its per-run events are not ours, but its job snapshots are, so the case
  // list and cohort still follow it file by file and reload once when it ends.
  const registerBatchJobFollower = (): (() => void) | null => {
    if (!api?.jobs?.onChanged) return null

    const follow = (job: Job): void => {
      const active = isActiveJob(job)
      if (job.kind === 'import_single') {
        // One case: nothing to show before its end. An import dialog of this
        // page that waits for it reloads the list itself, and a batch that
        // imports file by file is followed as a batch.
        const awaited = importStore.isActive || runningBatches.size > 0
        if (!active && !awaited) void handleBatchImportComplete()
        return
      }
      if (job.kind !== 'import_batch') return
      if (endedBatches.has(job.id)) return
      if (active) {
        runningBatches.set(job.id, job)
      } else {
        runningBatches.delete(job.id)
        endedBatches.add(job.id)
      }
      const runId = (job.params as { runId?: unknown } | undefined)?.runId
      if (typeof runId === 'string') {
        if (finishedOwnRuns.has(runId)) return
        if (importStore.isCurrentBatchRun(runId)) {
          // Our own batch reports through its run events while it runs. Its
          // end is taken from the job as well: the completion event can be
          // lost (the wizard's promise then settles by polling), and the
          // reload must not depend on it.
          if (active) return
          finishedOwnRuns.add(runId)
          void handleBatchImportComplete()
          return
        }
      }
      if (active) {
        const done = job.progress?.current ?? 0
        if (done > (followedJobProgress.get(job.id) ?? 0)) {
          followedJobProgress.set(job.id, done)
          liveRefresh.call()
        }
        return
      }
      followedJobProgress.delete(job.id)
      void handleBatchImportComplete()
    }

    // The event for the end can be lost; the polled job list then tells.
    const { jobs: polledJobs } = useBackgroundJobs()
    const stopPolled = watch(polledJobs, (polled) => {
      for (const [id, last] of [...runningBatches]) {
        const job = polled.find((candidate) => candidate.id === id)
        if (job === undefined) follow({ ...last, status: 'failed' })
        else if (!isActiveJob(job)) follow(job)
      }
    })
    const unsubscribe = api.jobs.onChanged(follow)
    return () => {
      stopPolled()
      unsubscribe()
    }
  }

  const registerBatchFileCompleteListener = (): (() => void) | null => {
    if (!api) return null

    return api.batchImport.onFileComplete((event) => {
      if (!importStore.isCurrentBatchRun(event.runId)) return
      if (event.status === 'success') liveRefresh.call()
    })
  }

  onMounted(() => {
    cleanupBatchImportComplete = registerBatchImportCompletionListener()
    cleanupBatchFileComplete = registerBatchFileCompleteListener()
    cleanupBatchJobFollower = registerBatchJobFollower()
  })

  onUnmounted(() => {
    cleanupBatchImportComplete?.()
    cleanupBatchFileComplete?.()
    cleanupBatchJobFollower?.()
    liveRefresh.cancel()
  })

  return {
    handleDatabaseSwitched,
    handleDriveBack,
    handleImportComplete,
    handleBatchImportComplete,
    setupBatchImportCompletionListener: registerBatchImportCompletionListener,
    setupBatchFileCompleteListener: registerBatchFileCompleteListener,
    setupBatchJobFollower: registerBatchJobFollower
  }
}
