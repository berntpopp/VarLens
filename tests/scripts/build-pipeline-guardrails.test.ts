import { readFileSync } from 'fs'
import { resolve } from 'path'

import { describe, expect, test } from 'vitest'

const ROOT = resolve(__dirname, '..', '..')
const scripts = (
  JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8')) as {
    scripts: Record<string, string>
  }
).scripts

const WORKFLOW_DIR = resolve(ROOT, '.github', 'workflows')
const readWorkflow = (name: string): string => readFileSync(resolve(WORKFLOW_DIR, name), 'utf8')

describe('native rebuild stays cacheable', () => {
  // `-f` disables @electron/rebuild's own skip logic AND its module-state
  // cache, which is what made the binary recompile on every install, every
  // `make dev`, and 8 times per build.yml run. Correctness is enforced by
  // scripts/native/assert-native-abi.mjs instead.
  //
  // 2026-08 fix round 1: a bare `-f` token match missed bundled short-flag
  // clusters. @electron/rebuild's CLI parses args with Node's
  // `util.parseArgs`, which folds `-f -w <module>` into the equivalent
  // `-fw <module>` — same force-rebuild behavior, invisible to a
  // whitespace-anchored `-f` token match. Match any single-dash short-flag
  // cluster containing the letter `f` instead. `--force-abi` also gets an
  // explicit ban: it overrides the ABI @electron/rebuild targets, which is
  // a different flag from `--force` but the same "bypass the cache-aware
  // wrapper" hazard (it is already caught as a substring of `--force`, but
  // named here so a reader doesn't mistake it for an oversight).
  test.each(['postinstall', 'rebuild:electron', 'rebuild:node'])(
    '`%s` does not force a native rebuild',
    (name) => {
      expect(scripts[name]).not.toMatch(/(^|\s)-[a-z]*f[a-z]*(\s|$)/i)
      expect(scripts[name]).not.toContain('--force')
      expect(scripts[name]).not.toContain('--force-abi')
    }
  )

  test.each(['postinstall', 'rebuild:electron', 'rebuild:node'])(
    '`%s` routes through the cache-aware rebuild script',
    (name) => {
      expect(scripts[name]).toContain('scripts/native/rebuild-native.mjs')
    }
  )

  test('postinstall selects its runtime while explicit rebuilds stay deterministic', () => {
    expect(scripts.postinstall).toMatch(/rebuild-native\.mjs install$/)
    expect(scripts['rebuild:electron']).toMatch(/rebuild-native\.mjs electron$/)
    expect(scripts['rebuild:node']).toMatch(/rebuild-native\.mjs node$/)
  })

  // The package.json scripts above can never contain `-f` themselves — they
  // only invoke this file, which is where the actual `@electron/rebuild`
  // call (and thus the actual hazard) lives. Guarding only the npm scripts
  // watches a place `-f` structurally cannot return to; this guards the
  // place it can.
  //
  // The flag cluster is passed as a JS array element (e.g. `'-f'` or `'-fw'`),
  // not a whitespace-separated shell token, so the boundary class from the
  // npm-script check above must also treat a quote, comma, or paren as a
  // valid flag boundary — otherwise `'-f', '-w'` would slip past a
  // whitespace-only boundary undetected.
  test('the live @electron/rebuild invocation in rebuild-native.mjs never forces a rebuild', () => {
    const source = readFileSync(resolve(ROOT, 'scripts', 'native', 'rebuild-native.mjs'), 'utf8')
    expect(source).not.toMatch(/(^|[\s"'(,])-[a-z]*f[a-z]*([\s"'),]|$)/i)
    expect(source).not.toContain('--force')
    expect(source).not.toContain('--force-abi')
  })
})

describe('memory clamps from the June 2026 incident stay in place', () => {
  // Measured: --concurrency=auto was SLOWER (22.9s vs 21.3s) and used
  // 34.6GB vs 3.4GB, because each worker builds its own TS program.
  test('eslint concurrency stays off', () => {
    expect(scripts.lint).toContain('--concurrency=off')
    expect(scripts['lint:check']).toContain('--concurrency=off')
    expect(scripts['lint:check']).not.toContain('--concurrency=auto')
  })

  test('typecheck stays serialized', () => {
    // 2026-08 fix round 1: banning only `run-p` was insufficient.
    // `npm-run-all2` is already a devDependency and ships `npm-run-all
    // --parallel ...` as an equivalent alias with no new dependency
    // required; `concurrently` reproduces the identical fan-out. Any of
    // these recreates the June 2026 blowup (each worker builds its own TS
    // program: 34.6GB vs 3.4GB serialized) while still containing `&&`
    // somewhere in the script.
    expect(scripts.typecheck).not.toContain('run-p')
    expect(scripts.typecheck).not.toContain('npm-run-all')
    expect(scripts.typecheck).not.toContain('--parallel')
    expect(scripts.typecheck).not.toContain('concurrently')
    // `&&` alone is a weak positive signal — it doesn't prove the whole
    // script is serial, only that sequential chaining syntax is present
    // somewhere. Kept alongside the bans above, which do the actual
    // regression-catching, as evidence the chained style hasn't been
    // swapped for a runner wholesale.
    expect(scripts.typecheck).toContain('&&')
  })

  test('the Makefile does not fan out with -j', () => {
    // 2026-08 fix round 1: `-j\d+` only caught the digit-glued spelling.
    // `$(MAKE) -j 4` (space-separated, valid GNU Make) and a bare
    // `$(MAKE) -j` (unbounded parallelism — the actual worst case behind
    // the June 2026 incident) both slipped through. Ban `-j` outright,
    // regardless of what follows it.
    const makefile = readFileSync(resolve(ROOT, 'Makefile'), 'utf8')
    expect(makefile).not.toMatch(/\$\(MAKE\)\s+-j/)
  })
})

describe('cross-workflow rebuild elimination (spec Phase 8)', () => {
  test('never caches the bare .cache root, which would collide with tsbuildinfo', () => {
    // Catches every spelling of "cache the whole .cache root" that YAML
    // allows: unquoted, single-quoted, double-quoted, with-or-without a
    // trailing slash — and the block-scalar `path: |` form (build.yml's own
    // "Restore lint caches" step already uses that style for a multi-path
    // cache list, so it is the most realistic way a future author would
    // accidentally cache the whole root instead of a scoped subdirectory).
    const bareCacheEntry = /^[ \t]*(['"]?)\.cache\/?\1[ \t]*$/m

    for (const name of ['build.yml', 'web-ci.yml', 'publish-web.yml', 'docs.yml']) {
      const yaml = readWorkflow(name)

      // Single-line form: `path: .cache`, `path: '.cache'`, `path: ".cache"`,
      // `path: .cache/`, and quoted-with-slash variants.
      expect(yaml, `${name} must not cache the bare .cache root`).not.toMatch(
        /^[ \t]*path:[ \t]*(['"]?)\.cache\/?\1[ \t]*$/m
      )

      // Block-scalar form: `path: |` (or `>`, with optional chomping
      // indicator) followed by one or more indented entries, one per line.
      // A block entry qualifies only while it is indented deeper than the
      // `path:` key itself — that is how YAML delimits the scalar block, and
      // it is also what stops this capture at the next mapping key (e.g.
      // `key:`) which sits back at the `path:` key's own indentation.
      for (const match of yaml.matchAll(
        /^([ \t]*)path:[ \t]*[|>][+-]?[ \t]*\n((?:\1[ \t]+\S.*\n?)*)/gm
      )) {
        const block = match[2]
        expect(
          block,
          `${name} must not cache the bare .cache root in a block-scalar path list`
        ).not.toMatch(bareCacheEntry)
      }
    }
  })

  test('keys native caches on runtime, Node ABI, os, arch, Electron and the native module version without partial restores', () => {
    // Task 7 (build.yml, web-ci.yml, publish-web.yml, docs.yml, setup-web-ci action) and release.yml
    // (which must have none — it promotes build.yml's artifacts, it never
    // rebuilds) are all scanned. A per-file "at least one" minimum would be
    // wrong here because release.yml legitimately has zero; the vacuous-pass
    // guard below is instead "at least one across the whole set", with
    // release.yml's zero asserted separately and explicitly further down.
    const targets = [
      { name: 'build.yml', yaml: readWorkflow('build.yml') },
      { name: 'web-ci.yml', yaml: readWorkflow('web-ci.yml') },
      { name: 'publish-web.yml', yaml: readWorkflow('publish-web.yml') },
      { name: 'docs.yml', yaml: readWorkflow('docs.yml') },
      {
        name: 'setup-web-ci/action.yml',
        yaml: readFileSync(resolve(ROOT, '.github/actions/setup-web-ci/action.yml'), 'utf8')
      },
      { name: 'release.yml', yaml: readWorkflow('release.yml') }
    ]
    let totalKeys = 0

    for (const { name, yaml } of targets) {
      const keys = [...yaml.matchAll(/key:\s*(native-[^\n]*)/g)].map((m) => m[1])
      totalKeys += keys.length

      for (const key of keys) {
        expect(key, `${name}: native cache must separate Node and Electron`).toContain(
          'env.VARLENS_NATIVE_RUNTIME'
        )
        expect(key, `${name}: native cache must pin the Node ABI`).toContain('node-abi')
        expect(
          key,
          `${name}: native cache must pin the Node version and rebuild scripts`
        ).toContain("hashFiles('.nvmrc', 'scripts/native/**')")
        expect(key, `${name}: native- key must pin runner.os`).toContain('runner.os')
        expect(key, `${name}: native- key must pin runner.arch`).toContain('runner.arch')
        expect(key, `${name}: native- key must pin the electron version`).toContain(
          'electron-ver.outputs.ver'
        )
        // The module version, not the whole lockfile: every release bump
        // rewrites the lockfile and used to force a cold compile on all runners.
        expect(key, `${name}: native- key must pin the native module version`).toContain(
          'electron-ver.outputs.mod'
        )
        expect(key).not.toContain("hashFiles('package-lock.json')")
      }

      // A partial match would leave a wrong-ABI .node on disk. No fallback,
      // ever. Scoped to `native-` keys only — the `ebtools-` toolset cache
      // legitimately uses restore-keys, and must not trip this assertion.
      const nativeBlocks = yaml.split('key: native-').slice(1)
      for (const block of nativeBlocks) {
        const untilNextStep = block.split(/\n\s*-\s/)[0]
        expect(untilNextStep, `${name}: native cache must not declare restore-keys`).not.toContain(
          'restore-keys'
        )
      }
    }

    expect(
      totalKeys,
      'at least one scanned workflow must declare a native- cache key'
    ).toBeGreaterThan(0)

    // Explicit, not just relying on the loop above passing vacuously on zero
    // keys: proves release.yml staying rebuild-free (see the "no longer
    // builds or packages" test below) also stays cache-free, so a future
    // regression that reintroduces a native rebuild there is caught here too.
    const releaseKeys = [...readWorkflow('release.yml').matchAll(/key:\s*(native-[^\n]*)/g)]
    expect(releaseKeys.length, 'release.yml must not declare any native- cache key').toBe(0)
  })

  test('release.yml never rebuilds the app', () => {
    // Promotion is the rule: release.yml ships what build.yml built for the
    // tagged SHA. The one sanctioned exception is the Windows signing re-wrap
    // (scripts/release/rewrap-windows.mjs), which runs electron-builder with
    // `--prepackaged` over build.yml's own app directory — it wraps new
    // installers around signed copies of the same files and never compiles or
    // packs. Any other electron-builder or electron-vite call here is a rebuild.
    const yaml = readWorkflow('release.yml')
    expect(yaml, 'release.yml must promote build.yml artifacts, not rebuild').not.toMatch(
      /^\s*(run:|-)?\s*(npx |npm exec )?electron-builder\b/m
    )
    expect(yaml).not.toContain('npx electron-builder')
    expect(yaml).not.toContain('electron-vite build')
    expect(yaml).not.toContain('npm run dist')
    expect(yaml).not.toContain('make dist')
    const rewrap = readFileSync(resolve(ROOT, 'scripts/release/rewrap-windows.mjs'), 'utf8')
    expect(rewrap).toContain("'--prepackaged'")
  })

  test('release.yml grants actions:read so it can read another run’s artifacts', () => {
    expect(readWorkflow('release.yml')).toContain('actions: read')
  })

  test('release.yml makes an unsigned Windows release visible (issue #365)', () => {
    // Signing is deliberately gated on ESIGNER_ENABLED (eSigner quota). The
    // skip must stay loud in both the signing job and the publishing job —
    // without these steps a green run ships unsigned installers silently.
    const yaml = readWorkflow('release.yml')
    expect(yaml).toContain("SIGNING_RAN: ${{ vars.ESIGNER_ENABLED == 'true' }}")
    expect(yaml).toContain('signed: ${{ steps.signing-status.outputs.signed }}')
    expect(yaml).toContain('WINDOWS_SIGNED: ${{ needs.sign-windows.outputs.signed }}')
    expect(yaml.match(/::warning title=Unsigned Windows release/g)?.length).toBe(2)
    // Visibility only: the report must not turn the gate into a hard failure.
    expect(yaml).not.toMatch(/::error[^\n]*ESIGNER_ENABLED/)
  })

  test('build.yml can be re-run against a ref, so expired artifacts are recoverable', () => {
    // `gh run rerun` is only permitted for 30 days; artifacts are retained for 90.
    expect(readWorkflow('build.yml')).toContain('workflow_dispatch:')
  })

  test('installer uploads fail loudly rather than producing an empty artifact', () => {
    const yaml = readWorkflow('build.yml')
    // Bounded the same way the native-cache assertion above bounds its
    // per-key block: split on the marker, then cut each resulting chunk off
    // at the next step so an unrelated later upload-artifact step (build.yml
    // already has several, and will gain more) can't satisfy this by
    // coincidence. `.length` is asserted explicitly rather than relying on
    // a `for` loop over zero blocks to fail — an empty array would otherwise
    // pass vacuously, which is exactly the silent defeat this guards against.
    const installerUploads = yaml.split('installers-').slice(1)
    expect(
      installerUploads.length,
      'build.yml must declare at least one installers- artifact upload'
    ).toBeGreaterThan(0)
    for (const upload of installerUploads) {
      const untilNextStep = upload.split(/\n\s*-\s/)[0]
      expect(untilNextStep, 'installers- upload step must set if-no-files-found: error').toContain(
        'if-no-files-found: error'
      )
    }
  })
})

describe('local Postgres volume is tied to the image major', () => {
  // A data dir from another major (e.g. PG18's `18/docker` layout) makes the
  // container run initdb on a non-empty folder and crash-loop forever.
  test('the data volume name carries the postgres image major', () => {
    const compose = readFileSync(resolve(ROOT, 'docker-compose.postgres.yml'), 'utf8')
    const major = /image:\s*postgres:(\d+)/.exec(compose)?.[1]
    const volume = /-\s*(\S+):\/var\/lib\/postgresql\/data/.exec(compose)?.[1]
    expect(major).toBeDefined()
    expect(volume).toContain(`pg${major}`)
  })
})

describe('coverage floors hold per file', () => {
  // Vitest checks a glob's *aggregate* unless the entry says `perFile`, and does
  // not inherit the top-level flag: two scoring files sat below a documented
  // 90 % branch floor while the run stayed green.
  test('every glob entry of coverage.thresholds sets perFile', async () => {
    const { default: config } = await import('../../vitest.config')
    const thresholds = config.test?.coverage?.thresholds ?? {}
    const globs = Object.entries(thresholds).filter(([, value]) => typeof value === 'object')
    expect(globs.length).toBeGreaterThan(0)
    for (const [glob, floor] of globs) expect(floor, glob).toMatchObject({ perFile: true })
  })
})
