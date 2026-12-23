/**
 * `variants:annotationChanged`: annotations, tags or the selected transcript of
 * a variant were changed. A hint where to read again; it carries neither the
 * new value nor who changed it. A save that changes several kinds is one event each.
 *
 * Desktop: sent to every window after a case annotation was saved. Web: sent to
 * every signed-in user (`src/web/server/annotation-events.ts`).
 */
export interface AnnotationChangeEvent {
  /** Null: rows of every case, or a global annotation. */
  caseId: number | null
  /** `variants.id`; null: several rows of the case. */
  variantId: number | null
  /**
   * `tag`: assigned or removed; `tag-list`: a tag itself; `transcript` (web):
   * another one is selected, and with it the gene, impact and protein change of
   * the variant; `any`: could be each of them.
   */
  kind: 'star' | 'comment' | 'acmg' | 'evidence' | 'tag' | 'tag-list' | 'transcript' | 'any'
  /** The locus of a changed global annotation, which the cases of that build share. */
  global?: { chr: string; pos: number; ref: string; alt: string; genomeBuild: string }
  /** Web: changed in another tab, browser or by another user. */
  elsewhere?: boolean
}

/** Stands in for events that were missed. */
export const ANY_ANNOTATION_CHANGED: AnnotationChangeEvent = {
  caseId: null,
  variantId: null,
  kind: 'any'
}

/** Names the browser tab that sends a request, so it can tell its own changes from others'. */
export const WEB_CLIENT_ID_HEADER = 'x-varlens-client'
