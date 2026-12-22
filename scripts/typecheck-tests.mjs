// Type-checks the Vitest suites (tsconfig.tests.json) against a per-file count
// of known errors that may only shrink. Vitest strips types without checking
// them, so a test can keep passing options the code dropped long ago.
//
// Usage:
//   node scripts/typecheck-tests.mjs            # gate, part of `npm run typecheck`
//   node scripts/typecheck-tests.mjs --update   # rewrite the baseline to the current counts
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import process from 'node:process'

const ROOT = resolve(import.meta.dirname, '..')
const BASELINE = join(ROOT, 'scripts', 'typecheck-tests-baseline.json')
const UPDATE = 'node scripts/typecheck-tests.mjs --update'

/**
 * Errors per test file. Sources pulled in by a test are left to their own
 * tsconfig project, whose libraries and globals differ from this one.
 */
export function countErrors(output) {
  const counts = {}
  for (const [, file] of output.matchAll(/^(tests\/[^(\n]+)\(\d+,\d+\): error TS\d+/gm)) {
    counts[file] = (counts[file] ?? 0) + 1
  }
  return Object.fromEntries(Object.entries(counts).sort(([a], [b]) => (a < b ? -1 : 1)))
}

export function compareCounts(current, baseline) {
  const files = [...new Set([...Object.keys(current), ...Object.keys(baseline)])].sort()
  const changed = files.map((file) => ({
    file,
    now: current[file] ?? 0,
    known: baseline[file] ?? 0
  }))
  return {
    grown: changed.filter(({ now, known }) => now > known),
    shrunk: changed.filter(({ now, known }) => now < known)
  }
}

/**
 * After a syntax error (TS1xxx) tsc stops before checking types, so every count
 * would read 0 and `--update` would empty the baseline.
 */
export function stoppedAtSyntax(output) {
  const codes = [...output.matchAll(/\berror TS(\d+):/g)].map(([, code]) => code)
  return codes.length > 0 && codes.every((code) => /^1\d{3}$/.test(code))
}

function runTsc() {
  const tsc = createRequire(join(ROOT, 'package.json')).resolve('typescript/bin/tsc')
  const result = spawnSync(
    process.execPath,
    [tsc, '--noEmit', '-p', 'tsconfig.tests.json', '--pretty', 'false'],
    { cwd: ROOT, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 }
  )
  if (result.error) throw result.error
  // Exit 2 with located errors is the expected state; anything else is a broken run.
  const unlocated = /^error TS\d+.*/m.exec(result.stdout)
  if (
    unlocated ||
    result.status === null ||
    (result.status !== 0 && !/error TS/.test(result.stdout))
  )
    throw new Error(`tsc did not run: ${unlocated?.[0] ?? result.stderr}`)
  if (stoppedAtSyntax(result.stdout))
    throw new Error(`tsc stopped at a syntax error:\n${result.stdout.slice(0, 500)}`)
  return result.stdout
}

function main() {
  const output = runTsc()
  const current = countErrors(output)
  const baseline = existsSync(BASELINE) ? JSON.parse(readFileSync(BASELINE, 'utf8')) : {}
  const { grown, shrunk } = compareCounts(current, baseline)
  const total = Object.values(current).reduce((sum, count) => sum + count, 0)
  const print = (line) => process.stdout.write(`${line}\n`)
  const describeChange = ({ file, now, known }) => `  ${file}: ${known} -> ${now}`

  if (process.argv.includes('--update')) {
    writeFileSync(BASELINE, `${JSON.stringify(current, null, 2)}\n`)
    if (grown.length > 0)
      print(`New type errors accepted:\n${grown.map(describeChange).join('\n')}`)
    print(`Baseline written: ${total} known errors in ${Object.keys(current).length} test files.`)
    return
  }
  if (grown.length > 0) {
    print(`New type errors in test files:\n${grown.map(describeChange).join('\n')}\n`)
    const files = new Set(grown.map(({ file }) => file))
    for (const line of output.split('\n')) if (files.has(line.split('(')[0])) print(line)
  }
  if (shrunk.length > 0) {
    print(`Fewer type errors than the baseline allows; lock them in with\n  ${UPDATE}`)
    print(shrunk.map(describeChange).join('\n'))
  }
  if (grown.length > 0 || shrunk.length > 0) process.exit(1)
  print(`Test types: no new errors (${total} known).`)
}

const isDirectRun =
  process.argv[1] &&
  (() => {
    try {
      return realpathSync(process.argv[1]) === import.meta.filename
    } catch {
      return false
    }
  })()

if (isDirectRun) main()
