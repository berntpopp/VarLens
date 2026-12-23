import type { Plugin } from 'vite'

/**
 * pdbe-molstar 3.13 extensions import the plugin class from the package's
 * `index.js`, which imports the viewer, which imports the extensions. Bundled,
 * `index.js` then runs before the class exists and the 3D viewer fails with
 * "Cannot access … before initialization". The class lives in `viewer.js`.
 */
export function pdbeMolstarCycle(): Plugin {
  return {
    name: 'pdbe-molstar-cycle',
    enforce: 'pre',
    resolveId(source, importer) {
      const inExtension = /[\\/]pdbe-molstar[\\/]lib[\\/]extensions[\\/]/.test(importer ?? '')
      if (source !== '../..' || !inExtension) return null
      return this.resolve('../../viewer.js', importer)
    }
  }
}
