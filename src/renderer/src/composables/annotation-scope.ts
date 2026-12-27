/** Whose name an annotation is saved under, and the genome build a view shows. */
import { hasInjectionContext, inject, toValue, type InjectionKey, type MaybeRefOrGetter } from 'vue'
import { useSettingsStore } from '../stores/settingsStore'

/** Current user name for the audit trail. */
export function getUserName(): string | undefined {
  try {
    const settings = useSettingsStore()
    return settings.userName || undefined
  } catch {
    // Pinia not available (e.g. in unit tests without store setup)
    return undefined
  }
}

/**
 * Genome build of the variants a view shows: global annotations are keyed by
 * it (#577). The case and cohort views provide it; a component outside them
 * (the details panel) passes `useAnnotations({ genomeBuild })`.
 */
export const AnnotationBuildKey: InjectionKey<MaybeRefOrGetter<string | null>> =
  Symbol('annotationBuild')

export interface UseAnnotationsOptions {
  genomeBuild?: MaybeRefOrGetter<string | null>
}

/** The build of this caller: its option, else the view's, else unknown. */
export function buildGetter(options: UseAnnotationsOptions): () => string | null {
  const source =
    options.genomeBuild ?? (hasInjectionContext() ? inject(AnnotationBuildKey, null) : null)
  return () => (source === null ? null : (toValue(source) ?? null))
}
