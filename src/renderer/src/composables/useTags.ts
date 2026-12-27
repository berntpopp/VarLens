/**
 * The tags of the open database: the list and its create/update/delete.
 *
 * The list is server data and lives in the query cache (`queries/tags.ts`).
 * Tags assigned to a variant are in `useVariantTags`.
 */

import { computed } from 'vue'
import { useQuery } from '@pinia/colada'
import type { Tag } from '../../../shared/types/database-entities'
import { unwrapIpcResult } from '../../../shared/types/errors'
import { loadIfAllowed, queryApi } from '../queries/gate'
import { deletedMeanwhile, notSaved, unwrapDeleted, unwrapSaved } from './refused-saves'
import { invalidateTags, tagListQuery } from '../queries/tags'

type ShownTag = Pick<Tag, 'id' | 'name' | 'color'>

export function useTags() {
  const { data, refresh } = useQuery(tagListQuery)
  const tags = computed<Tag[]>(() => data.value ?? [])

  /** Resolves once the tag list has loaded (or failed; failures are logged). */
  function loadTags(): Promise<void> {
    return loadIfAllowed('workflow.tags', refresh)
  }

  function getTags(): Tag[] {
    return tags.value
  }

  async function createTag(name: string, color: string): Promise<Tag> {
    const tag = unwrapIpcResult(await queryApi().tags.create(name, color))
    await invalidateTags(false)
    return tag
  }

  /**
   * Stores what differs from the tag that the form was filled with (`shown`).
   * Refused when somebody else has changed the same meanwhile.
   */
  async function updateTag(shown: ShownTag, entered: Omit<ShownTag, 'id'>): Promise<void> {
    const fields = (['name', 'color'] as const).filter((field) => entered[field] !== shown[field])
    if (fields.length === 0) return
    const updates = Object.fromEntries(fields.map((field) => [field, entered[field]]))
    const expected = Object.fromEntries(fields.map((field) => [field, [shown[field]]]))
    await unwrapSaved(
      await queryApi().tags.update(shown.id, updates, expected),
      ({ stored }) => (stored === null ? deletedMeanwhile('tag') : notSaved(fields.join(' or '))),
      () => invalidateTags(true)
    )
    await invalidateTags(true)
  }

  /** Refused when the tag has another name or color by now than `shown`. */
  async function deleteTag({ id, name, color }: ShownTag): Promise<void> {
    await unwrapDeleted(
      await queryApi().tags.delete(id, { name: [name], color: [color] }),
      'tag',
      () => invalidateTags(true)
    )
    await invalidateTags(true)
  }

  /** Number of variants the tag is assigned to. */
  async function getTagUsageCount(tagId: number): Promise<number> {
    return unwrapIpcResult(await queryApi().tags.getUsageCount(tagId))
  }

  return { loadTags, getTags, createTag, updateTag, deleteTag, getTagUsageCount }
}

/** What was entered in a form that was filled with `shown`, once `stored` takes its place. */
export function entriesOnStored(
  entered: Omit<ShownTag, 'id'>,
  shown: ShownTag,
  stored: ShownTag
): Omit<ShownTag, 'id'> {
  const { name, color } = entered
  return {
    name: name === shown.name ? stored.name : name,
    color: color === shown.color ? stored.color : color
  }
}

// Predefined tag colors for the color picker
export const TAG_COLORS = [
  '#F44336', // Red
  '#E91E63', // Pink
  '#9C27B0', // Purple
  '#673AB7', // Deep Purple
  '#3F51B5', // Indigo
  '#2196F3', // Blue
  '#03A9F4', // Light Blue
  '#00BCD4', // Cyan
  '#009688', // Teal
  '#4CAF50', // Green
  '#8BC34A', // Light Green
  '#CDDC39', // Lime
  '#FFEB3B', // Yellow
  '#FFC107', // Amber
  '#FF9800', // Orange
  '#FF5722', // Deep Orange
  '#795548', // Brown
  '#9E9E9E', // Grey
  '#607D8B' // Blue Grey
]
