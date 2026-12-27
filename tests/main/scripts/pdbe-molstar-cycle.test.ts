/** The 3D viewer's bundle defines the plugin class before anything reads it. */
import { resolve } from 'node:path'
import { build, type Rollup } from 'vite'
import { expect, it } from 'vitest'
import { pdbeMolstarCycle } from '../../../scripts/web/pdbe-molstar-cycle'

const ROOT = resolve(__dirname, '../../..')

it('loads the pdbe-molstar viewer without its entry module', async () => {
  const output = (await build({
    root: ROOT,
    configFile: false,
    logLevel: 'silent',
    plugins: [pdbeMolstarCycle()],
    build: {
      write: false,
      minify: false,
      lib: { entry: resolve(ROOT, 'node_modules/pdbe-molstar/lib/viewer.js'), formats: ['es'] },
      // Only pdbe-molstar's own modules matter here.
      rollupOptions: { external: (id) => /^(molstar|react|rxjs|tslib|lodash)/.test(id) }
    }
  })) as Rollup.RollupOutput[]
  const code = output[0].output[0].code

  expect(code).toContain('class PDBeMolstarPlugin')
  // `index.js` is what assigns this; it reads the class before it is defined.
  expect(code).not.toContain('window.PDBeMolstarPlugin')
})
