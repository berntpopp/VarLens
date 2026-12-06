import { z } from 'zod'
import { BrowserWindow, dialog, shell } from 'electron'
import type { HandlerDependencies } from '../types'
import { mainLogger } from '../../services/MainLogger'
import { wrapHandler } from '../errorHandler'
import { setUserDomains, isUrlSafeForExternal } from '../../utils/url-validation'

/**
 * Shell IPC handlers
 * Channels: shell:openExternal, shell:updateUserDomains
 *
 * Opens external URLs in the system browser with security validation.
 * Only HTTPS URLs on whitelisted domains are allowed.
 */

/** Schema for URL string */
const UrlSchema = z.string().min(1).max(2048)

/** Schema for user domains array */
const UserDomainsSchema = z.array(z.string().min(1).max(253)).max(100)

export function registerShellHandlers({ ipcMain }: HandlerDependencies): void {
  const confirmedUserDomains = new Set<string>()

  ipcMain.handle('shell:updateUserDomains', async (_event, domains: unknown) => {
    return wrapHandler(async () => {
      // ANTI-07: Runtime validation at IPC boundary
      const validated = UserDomainsSchema.safeParse(domains)
      if (!validated.success) {
        mainLogger.error(
          `Invalid shell:updateUserDomains params: ${validated.error.message}`,
          'shell'
        )
        throw new Error('Invalid parameters')
      }
      confirmedUserDomains.clear()
      setUserDomains(validated.data)
    })
  })

  ipcMain.handle('shell:openExternal', async (_event, url: unknown) => {
    return wrapHandler(async () => {
      // ANTI-07: Runtime validation at IPC boundary
      const validated = UrlSchema.safeParse(url)
      if (!validated.success) {
        mainLogger.error(`Invalid shell:openExternal params: ${validated.error.message}`, 'shell')
        throw new Error('Invalid parameters')
      }

      if (!isUrlSafeForExternal(validated.data)) {
        mainLogger.warn(`Blocked attempt to open untrusted URL: ${validated.data}`, 'shell')
        throw new Error('URL not allowed')
      }

      // F-20: If the URL is only allowed via a renderer-configured user domain
      // (not in the built-in clinical allowlist), require explicit native
      // confirmation once per session for that hostname.
      if (!isUrlSafeForExternal(validated.data, { includeUserDomains: false })) {
        const hostname = new URL(validated.data).hostname.toLowerCase()
        if (!confirmedUserDomains.has(hostname)) {
          const parent = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]
          const options = {
            type: 'question' as const,
            buttons: ['Cancel', 'Open External Site'],
            defaultId: 0,
            cancelId: 0,
            title: 'Open Custom External Domain',
            message: `Open external link to "${hostname}"?`,
            detail:
              'This domain is not in VarLens built-in clinical resources. Confirm only if you trust this destination.'
          }
          const response =
            parent !== undefined
              ? await dialog.showMessageBox(parent, options)
              : await dialog.showMessageBox(options)
          if (response.response !== 1) {
            throw new Error('External URL opening cancelled by user')
          }
          confirmedUserDomains.add(hostname)
        }
      }

      await shell.openExternal(validated.data)
      return { success: true }
    })
  })
}
