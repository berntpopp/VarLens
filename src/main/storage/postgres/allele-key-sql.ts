/**
 * The bounded key of a (ref, alt) pair in the unique indexes (migration
 * 0043_long_allele_indexes.sql): a btree cannot hold a raw kilobase allele.
 * PostgreSQL finds the index of an ON CONFLICT target by its expressions, so
 * every upsert on coordinates names the pair through this function.
 */
export function alleleKeySql(qualify: (name: string) => string): string {
  return `${qualify('allele_key')}(ref, alt)`
}

/** The bounded key of any other imported text in those indexes, in their collation. */
export function textKeySql(qualify: (name: string) => string, text: string): string {
  return `${qualify('text_key')}(${text}) COLLATE "C"`
}
