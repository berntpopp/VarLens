/**
 * Side-effect module: installs the typed HTTP `window.api` client and the web
 * runtime marker. `src/web/bootstrap.ts` imports this BEFORE the renderer
 * entry; ES modules evaluate their static imports in order, so the
 * renderer sees `window.api` already set when its setup code runs.
 */
import type { WindowAPI } from '../../shared/types/api'
import { createApi } from './api'
import { watchSignedInUser } from './page-user-watch'
;(window as Window & { api: WindowAPI; __VARLENS_WEB__: true }).__VARLENS_WEB__ = true
;(window as Window & { api: WindowAPI }).api = createApi()
watchSignedInUser()
