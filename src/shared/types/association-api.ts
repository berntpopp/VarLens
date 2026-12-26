/** The gene burden part of `window.api.cohort`. */
import type { z } from 'zod'

import type { IpcResult } from './errors'
import type { AssociationConfigSchema } from './ipc-schemas'

export type BurdenSettings = z.infer<typeof AssociationConfigSchema>

export interface EarlierAssociationRun {
  config: BurdenSettings
  progress: { completed: number; total: number }
}

export interface AssociationAPI {
  runAssociation: (config: unknown) => Promise<IpcResult<unknown>>
  cancelAssociation: () => Promise<IpcResult<void>>
  onAssociationProgress: (
    callback: (progress: { completed: number; total: number }) => void
  ) => () => void
  /**
   * Web: the user's latest analysis, running or just finished, that another
   * page started (before a reload, in another tab). `onFound` gets its
   * settings; the promise resolves with its result like `runAssociation`, or
   * with null when there is none. Desktop: always null.
   */
  resumeAssociation: (onFound: (run: EarlierAssociationRun) => void) => Promise<IpcResult<unknown>>
}
