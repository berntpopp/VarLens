import { z } from 'zod'

/**
 * Longest identifier a person can store. Postgres indexes these columns, and a
 * btree entry holds about 2,700 bytes; SQLite would take any length, so the
 * limit is checked here for both.
 */
export const MAX_IDENTIFIER_LENGTH = 200

/** A required identifier; `label` is how the message for the user names it. */
export function identifierSchema(label: string): z.ZodString {
  return z
    .string()
    .min(1)
    .refine((value) => value.length <= MAX_IDENTIFIER_LENGTH, {
      message: `${label} is too long. It can have at most ${MAX_IDENTIFIER_LENGTH} characters.`,
      params: { forUser: true }
    })
}

/** The text of the first issue written for the user; other issues speak of the schema. */
export function identifierProblem(error: z.ZodError): string | undefined {
  return error.issues.find((issue) => issue.code === 'custom' && issue.params?.forUser === true)
    ?.message
}
