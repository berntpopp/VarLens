import { z } from 'zod'

const RoleSchema = z.enum([
  'proband',
  'father',
  'mother',
  'sibling',
  'partner',
  'other',
  'tumor',
  'normal'
])
const AffectedStatusSchema = z.enum(['affected', 'unaffected', 'unknown'])

/** Far above any family; every member is one row. */
const MAX_MEMBERS = 1000

/** `members` replaces all members in the same transaction. */
export const AnalysisGroupUpdateSchema = z.object({
  name: z.string().min(1).max(200).optional(),
  description: z.string().max(1000).nullable().optional(),
  members: z
    .array(
      z.object({
        caseId: z.number().int().positive(),
        role: RoleSchema,
        affectedStatus: AffectedStatusSchema,
        individualId: z.string().nullish()
      })
    )
    .max(MAX_MEMBERS)
    .optional()
})

export const AnalysisGroupCreateArgsSchema = z
  .tuple([
    z.object({
      name: z.string().min(1).max(200),
      groupType: z.enum(['family', 'tumor_normal']).optional(),
      description: z.string().max(1000).nullable().optional()
    })
  ])
  .rest(z.unknown())

export const AnalysisGroupMemberAddArgsSchema = z
  .tuple([
    z.object({
      groupId: z.number().int().positive(),
      caseId: z.number().int().positive(),
      role: RoleSchema,
      affectedStatus: AffectedStatusSchema.optional(),
      individualId: z.string().nullable().optional()
    })
  ])
  .rest(z.unknown())

export const AnalysisGroupInvokeBodySchemas = {
  create: z.object({
    args: AnalysisGroupCreateArgsSchema
  }),
  addMember: z.object({
    args: AnalysisGroupMemberAddArgsSchema
  })
} as const

export const AnalysisGroupUnknownResponseSchema = z.unknown()
