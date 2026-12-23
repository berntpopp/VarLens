import { readFileSync } from 'node:fs'
import { basename } from 'node:path'

import { expect } from 'vitest'

import { importOnWeb, SAME_ORIGIN_HEADERS, type WebDriver } from '../helpers/web-driver'
import { unwrapIpcResultForParity } from './electron-harness'

/** Uploads a file as the browser's file picker does; files staged earlier keep their ref. */
async function uploadOnWeb(driver: WebDriver, path: string): Promise<string> {
  if (path.startsWith('web-upload:')) return path
  const response = await driver.app.inject({
    method: 'POST',
    url: '/api/import/upload',
    payload: readFileSync(path),
    headers: {
      ...SAME_ORIGIN_HEADERS,
      cookie: driver.cookie,
      'content-type': 'application/octet-stream',
      'x-varlens-file-name': basename(path)
    }
  })
  expect(response.statusCode, response.body).toBe(200)
  return (response.json() as { ref: string }).ref
}

/** The web server takes upload refs, never paths, so every file argument is uploaded first. */
async function uploadFileArgs(
  driver: WebDriver,
  domain: string,
  method: string,
  args: unknown[]
): Promise<unknown[]> {
  const upload = (path: unknown): Promise<string> => uploadOnWeb(driver, path as string)
  const call = `${domain}.${method}`

  if (call === 'import.start' || call === 'batchImport.extractZip') {
    return [await upload(args[0]), ...args.slice(1)]
  }
  if (call === 'regionFiles.importBed') {
    return [args[0], await upload(args[1])]
  }
  if (call === 'import.startMultiFile') {
    const files: unknown[] = []
    for (const file of args[1] as Array<{ filePath: string }>) {
      files.push({ ...file, filePath: await upload(file.filePath) })
    }
    const filters = args[3] as { bedFile?: string } | undefined
    return [
      args[0],
      files,
      args[2],
      filters?.bedFile === undefined
        ? filters
        : { ...filters, bedFile: await upload(filters.bedFile) }
    ]
  }
  return args
}

export async function callWebApi<T>(
  driver: WebDriver,
  domain: string,
  method: string,
  args: unknown[] = []
): Promise<T> {
  const apiDomain = domain === 'batch-import' ? 'batchImport' : domain
  const webArgs = await uploadFileArgs(driver, apiDomain, method, args)
  if (apiDomain === 'import' && (method === 'start' || method === 'startMultiFile')) {
    return unwrapIpcResultForParity<T>(await importOnWeb(driver, method, webArgs))
  }
  const response = await driver.api(apiDomain, method, ...webArgs)
  expect(response.statusCode, response.body).toBe(200)
  if (response.body.trim() === '') return undefined as T
  return unwrapIpcResultForParity<T>(response.json())
}
