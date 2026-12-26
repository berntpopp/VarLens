import { z } from 'zod'

import { identifierSchema } from './identifier'

/** Setting the genes of a panel. */
export const PanelGenesSchema = z.object({
  panelId: z.number().int().positive(),
  genes: z
    .array(
      z.object({
        hgncId: identifierSchema('The HGNC ID of a gene'),
        symbol: z.string().min(1)
      })
    )
    .max(50000)
})

/** `genes` replaces all genes in the same transaction. */
export const PanelUpdateSchema = z.object({
  id: z.number().int().positive(),
  name: z.string().min(1).max(200).optional(),
  description: z.string().nullable().optional(),
  version: z.string().nullable().optional(),
  genes: PanelGenesSchema.shape.genes.optional()
})
