export const WEB_EVENT_VARIANTS_ANNOTATION_CHANGED = 'variants:annotationChanged'
export const WEB_EVENT_COHORT_SUMMARY_REBUILT = 'cohort:summaryRebuilt'
export const WEB_EVENT_IMPORT_PROGRESS = 'import:progress'
/** Web only: the result of an accepted import, with its `runId`. */
export const WEB_EVENT_IMPORT_COMPLETE = 'import:complete'
/** Web only: the import was not done; payload `{ runId, error }`. */
export const WEB_EVENT_IMPORT_FAILED = 'import:failed'
export const WEB_EVENT_BATCH_IMPORT_PROGRESS = 'batch-import:progress'
export const WEB_EVENT_BATCH_IMPORT_COMPLETE = 'batch-import:complete'
/** Web only: the batch job rejected; payload `{ runId, jobId, error }`. */
export const WEB_EVENT_BATCH_IMPORT_FAILED = 'batch-import:failed'
export const WEB_EVENT_BATCH_IMPORT_FILE_COMPLETE = 'batch-import:fileComplete'
export const WEB_EVENT_ASSOCIATION_PROGRESS = 'cohort:geneBurdenProgress'
