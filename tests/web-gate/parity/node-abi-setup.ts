import Module from 'node:module'
import { existsSync } from 'node:fs'
import { basename } from 'node:path'

import { cachedBinary } from '../../../scripts/native/native-abi.mjs'

/**
 * These tests run Electron and, in this process, the web server. Both use the
 * SQLite addon but need it for different ABIs, and `node_modules` holds one
 * binary: Electron's. This process loads the Node one from the ABI cache.
 */
const nodeBinary = cachedBinary('node')

type Loader = (module: NodeJS.Module, filename: string) => void
const extensions = (Module as unknown as { _extensions: Record<string, Loader> })._extensions
const load = extensions['.node']

extensions['.node'] = (module, filename) =>
  load(
    module,
    basename(filename) === basename(nodeBinary) && existsSync(nodeBinary) ? nodeBinary : filename
  )
