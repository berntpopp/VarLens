/* eslint-disable vue/one-component-per-file */
/** Mounts every editor of an annotation with the real composables under it. */
import { vi, expect } from 'vitest'
import { defineComponent, h, provide, ref } from 'vue'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import type { Pinia } from 'pinia'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'

import AnnotationDialogs from '@renderer/components/AnnotationDialogs.vue'
import VariantDetailsPanel from '@renderer/components/VariantDetailsPanel.vue'
import { useAcmgUndo } from '@renderer/composables/useAcmgUndo'
import { AnnotationBuildKey, useAnnotations } from '@renderer/composables/useAnnotations'
import { AppStateKey, createAppState } from '@renderer/composables/useAppState'
import type { AnnotationScope } from '../../../src/shared/types/annotations'
import { CASE_ID, LOCUS, VARIANT_ID } from './stored-annotations'
import { queryPlugins } from './with-queries'

export type Dialogs = InstanceType<typeof AnnotationDialogs>

export const CASE_ROW = {
  id: VARIANT_ID,
  ...LOCUS,
  genome_build: 'GRCh38',
  gene_symbol: 'BRCA1'
}
export const COHORT_ROW = { ...LOCUS, genome_build: 'GRCh38', gene_symbol: 'BRCA1' }

interface EditorHost {
  pinia: Pinia
  /** Called with each message and, when it offers one, its Undo. */
  onSnack: (message: string, undo?: () => void) => void
}

const global = ({ pinia, onSnack }: EditorHost) => {
  const state = createAppState()
  state.setSnackbarHandler((message, _type, options) =>
    onSnack(
      message,
      (options as { action?: { callback: () => void } } | undefined)?.action?.callback
    )
  )
  return {
    plugins: [...queryPlugins(pinia), createVuetify({ components, directives })],
    provide: { [AppStateKey as symbol]: state }
  }
}

/** The dialogs as the tables mount them: real composables under a known build. */
export function mountAnnotationDialogs(
  caseId: number | null,
  annotationScope: AnnotationScope,
  host: EditorHost
): { wrapper: VueWrapper; dialogs: () => Dialogs } {
  const dialogs = ref<Dialogs | null>(null)
  const Inner = defineComponent({
    setup() {
      const annotationActions = { ...useAnnotations(), ...useAcmgUndo() }
      return () =>
        h(AnnotationDialogs, { ref: dialogs, caseId, annotationScope, annotationActions })
    }
  })
  const Host = defineComponent({
    setup() {
      provide(AnnotationBuildKey, () => 'GRCh38')
      return () => h(Inner)
    }
  })
  const wrapper = mount(Host, { global: global(host), attachTo: document.body })
  return { wrapper, dialogs: () => dialogs.value! }
}

export async function mountDetailsPanel(
  mode: 'case' | 'cohort',
  host: EditorHost
): Promise<VueWrapper> {
  const props = {
    open: true,
    variant: mode === 'case' ? CASE_ROW : COHORT_ROW,
    caseId: mode === 'case' ? CASE_ID : null,
    mode
  }
  const Layout = defineComponent({
    setup: () => () =>
      h(components.VLayout, null, () => h(VariantDetailsPanel, { ...props } as never))
  })
  const stub = { template: '<div />' }
  const wrapper = mount(Layout, {
    global: {
      ...global(host),
      stubs: {
        VariantIdentitySection: stub,
        ProteinPreviewStrip: stub,
        ExtensionDetailsSection: stub,
        TranscriptSection: stub,
        ScoresSection: stub,
        InfoFieldsSection: stub,
        ClinGenSpecChips: stub,
        TagsSection: stub,
        ActivityLogPanel: stub,
        ExternalLinksSection: stub
      }
    },
    attachTo: document.body
  })
  // The sections are split chunks; the first load of one takes over a second on a busy machine.
  await vi.waitFor(() => expect(wrapper.find('.comments-section').exists()).toBe(true), {
    timeout: 5000
  })
  await flushPromises()
  return wrapper
}
