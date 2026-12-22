// The Postgres repository gates of `make agent-check`: the pool.query(<literal>)
// count may only fall, and every runNamed logical name carries a :vN suffix.
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const TIGHTEN_COMMAND = 'node scripts/check-agent-health.mjs --tighten-baseline'

function collectPostgresViolations() {
  const repoDir = 'src/main/storage/postgres'
  const violations = []
  for (const f of readdirSync(repoDir)) {
    if (!f.endsWith('Repository.ts')) continue
    const text = readFileSync(join(repoDir, f), 'utf-8')
    const lines = text.split('\n')
    lines.forEach((line, idx) => {
      // Match pool.query('...') OR pool.query(`...`) OR client.query('...')
      // that is NOT inside a runNamed / runNamedDynamic call. Heuristic: the
      // call begins with pool.query or client.query, followed immediately by
      // a string literal opener.
      const m = line.match(/\b(pool|client)\.query\(\s*['"`]/)
      if (!m) return
      // Exclude bare transaction-control statements (BEGIN/COMMIT/ROLLBACK/
      // SAVEPOINT). These are correct, parameterless usage that will never be
      // converted to runNamed, so counting them inflates the baseline and lets
      // a real anti-pattern regression hide behind an unrelated txn-control
      // refactor. Only the parameterized / dynamic-SQL literal pattern the gate
      // is meant to drive down should be tracked.
      if (/\b(pool|client)\.query\(\s*['"`](BEGIN|COMMIT|ROLLBACK|SAVEPOINT)\b/i.test(line)) {
        return
      }
      violations.push({ file: f, line: idx + 1, snippet: line.trim().slice(0, 120) })
    })
  }
  return violations.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line)
}

export function bootstrapPostgresBaseline() {
  const violations = collectPostgresViolations()
  const baseline = {
    generatedAt: new Date().toISOString(),
    count: violations.length,
    violations
  }
  writeFileSync(
    'scripts/agent-health-postgres-baseline.json',
    JSON.stringify(baseline, null, 2) + '\n'
  )
  console.log(
    `Bootstrap baseline: ${baseline.count} violations across ${new Set(violations.map((v) => v.file)).size} files`
  )
  console.log(`Wrote scripts/agent-health-postgres-baseline.json`)
}

export function checkRunNamedVersionSuffix(root) {
  // B4 (Pass-2 verdict #2): every `runNamed(... { name: '...' })` logical name
  // must carry a `:vN` suffix. The version suffix is the only protection
  // against node-postgres's client-side "Prepared statements must be unique"
  // error — a same-name/different-text collision on one connection cannot be
  // recovered by the wrapper's 26000/42704 retry. `runNamedDynamic` keys via a
  // text hash on `baseName`, so its calls are exempt from the suffix rule.
  const repoDir = join(root, 'src/main/storage/postgres')
  if (!existsSync(repoDir)) {
    return []
  }

  const violations = []
  // A `name:` property only matters when it sits inside a runNamed / runNamedDynamic
  // call object. We track call context so unrelated `name:` literals (e.g. a
  // `table(name: 'tags' | 'variant_tags')` type annotation) never trip the guard.
  for (const file of readdirSync(repoDir)) {
    if (!file.endsWith('.ts')) continue
    const lines = readFileSync(join(repoDir, file), 'utf-8').split('\n')
    let inRunNamedCall = false
    lines.forEach((line, idx) => {
      if (/\brunNamed(Dynamic)?\s*[<(]/.test(line)) {
        inRunNamedCall = true
      }
      if (!inRunNamedCall) return
      // Close the call context once the call object's closing `})` is reached.
      if (/\}\s*\)/.test(line)) {
        inRunNamedCall = false
        // Still inspect this line: the `name:` may share the line, though in
        // practice it is on its own line above the closer.
      }
      const m = line.match(/(?<![A-Za-z0-9_])name:\s*['"`]([^'"`@]+)['"`]/)
      if (!m) return
      const logicalName = m[1]
      if (!/:v\d+$/.test(logicalName)) {
        violations.push({
          file,
          line: idx + 1,
          name: logicalName,
          snippet: line.trim().slice(0, 120)
        })
      }
    })
  }
  return violations.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line)
}

export function checkPostgresBaseline({ tighten }) {
  const baselinePath = 'scripts/agent-health-postgres-baseline.json'
  if (!existsSync(baselinePath)) {
    console.log(`(skip) ${baselinePath} not found — run --bootstrap-postgres-baseline to seed`)
    return
  }
  const baseline = JSON.parse(readFileSync(baselinePath, 'utf-8'))

  // Re-run the same grep as bootstrapPostgresBaseline to get the current set.
  const current = collectPostgresViolations()

  if (current.length > baseline.count) {
    console.error(
      `::error::pool.query(<literal>) violations increased from ${baseline.count} to ${current.length}`
    )
    const baselineSet = new Set(baseline.violations.map((v) => `${v.file}:${v.line}`))
    const newOnes = current.filter((v) => !baselineSet.has(`${v.file}:${v.line}`))
    for (const v of newOnes) {
      console.error(`  + ${v.file}:${v.line}  ${v.snippet}`)
    }
    process.exit(1)
  }
  if (current.length < baseline.count) {
    if (tighten) return bootstrapPostgresBaseline()
    console.error(
      `::error::pool.query(<literal>) violations fell from ${baseline.count} to ${current.length}; ` +
        `lower the baseline: ${TIGHTEN_COMMAND}`
    )
    process.exit(1)
  }
  console.log(`postgres baseline: ${current.length}/${baseline.count} violations remain`)
}
