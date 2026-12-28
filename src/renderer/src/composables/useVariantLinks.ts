/**
 * Composable for variant external link resolution
 *
 * Encapsulates link resolution logic: building URLs from variant data,
 * finding links for columns, and opening external links with feedback.
 */

import { ref } from 'vue'
import { useApiService } from './useApiService'
import { useExternalLinksStore, type ExternalLinkConfig } from '../stores/externalLinksStore'
import { logService } from '../services/LogService'
import { formatError } from '../utils/ipc-result'
import { unwrapIpcResult } from '../../../shared/types/errors'
import {
  resolveLinkGenomeBuild,
  resolveUrlTemplate,
  buildOmimUrl,
  toVariantLinkData,
  type LinkSubject,
  type VariantLinkData
} from '../utils/externalLinks'
import { buildGetter } from './annotation-scope'

interface SnackbarState {
  visible: boolean
  message: string
  color: string
}

export function useVariantLinks() {
  const { api } = useApiService()
  const linksStore = useExternalLinksStore()
  const getBuild = buildGetter({})

  // Snackbar state for error feedback
  const snackbar = ref<SnackbarState>({
    visible: false,
    message: '',
    color: 'error'
  })

  /** Extract link-relevant data from a variant row */
  const getVariantLinkData = (item: LinkSubject): VariantLinkData => toVariantLinkData(item)

  /** Build OMIM entry URL from a MIM number */
  const buildOmimEntryUrl = (mimNumber: string | null): string | null => {
    return buildOmimUrl(mimNumber)
  }

  /** Resolve a link by ID for a given variant */
  const resolveLink = (
    linkId: string,
    item: LinkSubject,
    genomeBuild?: string | null
  ): string | null => {
    const link = linksStore.enabledLinks.find((l) => l.id === linkId)
    if (link === undefined) return null
    return resolveUrlTemplate(
      link.urlTemplate,
      getVariantLinkData(item),
      resolveLinkGenomeBuild(
        genomeBuild ?? item.genome_build ?? getBuild(),
        linksStore.genomeBuild
      ),
      link.requiredFields
    )
  }

  /** Find the enabled link config for a given column */
  const getLinkForColumn = (column: string): ExternalLinkConfig | null => {
    return linksStore.enabledLinks.find((l) => l.column === column) ?? null
  }

  /** Open external link with visual feedback and error handling */
  const openExternalLink = async (url: string, event?: MouseEvent): Promise<void> => {
    if (!url) return

    // Brief highlight on clicked element
    const target = event?.currentTarget as HTMLElement
    if (target !== null && target !== undefined) {
      target.classList.add('external-link--clicked')

      setTimeout(() => target.classList.remove('external-link--clicked'), 200)
    }

    if (api) {
      try {
        const result = unwrapIpcResult(await api.shell.openExternal(url))
        if (!result.success) {
          snackbar.value = { visible: true, message: 'Could not open link', color: 'error' }
        }
      } catch (error) {
        logService.error('Failed to open external link: ' + formatError(error), 'links')
        snackbar.value = { visible: true, message: 'Could not open link', color: 'error' }
      }
    }
  }

  return {
    linksStore,
    snackbar,
    getVariantLinkData,
    buildOmimEntryUrl,
    resolveLink,
    getLinkForColumn,
    openExternalLink
  }
}
