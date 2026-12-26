import { APP_DOCUMENT_URL } from './security/app-protocol'

/**
 * Decide whether the main frame is allowed to navigate to `url` (fired from
 * the `will-navigate` webContents event).
 *
 * A compromised or malicious renderer script can trigger top-frame
 * navigation (e.g. `window.location = ...`, a same-tab link). If we let that
 * navigation through, the main frame keeps its preload/`window.api` bridge,
 * so navigating to an arbitrary page would hand it privileged IPC access.
 * The policy therefore only allows two destinations:
 *
 *  - the dev renderer origin (`ELECTRON_RENDERER_URL`), compared by WHATWG
 *    origin (not `startsWith`, which `http://localhost:5173.evil.com` would
 *    satisfy against `http://localhost:5173`);
 *  - the built app document, exactly, apart from a fragment. Compared as a
 *    whole URL: Node reports the origin of a custom scheme as 'null'.
 */
export function isMainWindowNavigationAllowed(
  url: string,
  rendererUrl: string | undefined
): boolean {
  try {
    const target = new URL(url)

    if (rendererUrl !== undefined && rendererUrl !== '') {
      const dev = new URL(rendererUrl)
      if (target.origin === dev.origin) return true
    }

    target.hash = ''
    return target.href === APP_DOCUMENT_URL
  } catch {
    return false
  }
}
