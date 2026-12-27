/** Opening another database that fails half way, or does not come to an end. */
import { expect, test, type Page } from '@playwright/test'
import { copyFileSync } from 'node:fs'
import { createServer, type Server, type Socket } from 'node:net'
import { join } from 'node:path'
import { stubOpenDialog } from './helpers/seeded-app'
import {
  createDatabase,
  importCase,
  PASSPHRASE,
  pickDatabase,
  slowDown,
  storedComments,
  withTwoDatabases
} from './helpers/two-databases'

/** What the page writes is stored in the database whose name it shows. */
async function expectPageAndMainAgree(page: Page, name: string, caseId: number): Promise<void> {
  await expect(page.getByTestId('database-picker')).toContainText(name)
  const info = await page.evaluate(() => window.api.database.info())
  expect(info).toMatchObject({ name })
  const comment = await page.evaluate(
    (id) => window.api.caseComments.create(id, 'Clinical Note', 'written after it'),
    caseId
  )
  expect(comment).toMatchObject({ content: 'written after it' })
}

test('the page shows the open database when its key could not be stored', async () => {
  test.setTimeout(150_000)
  await withTwoDatabases(async ({ app, page, dir, caseId, open }) => {
    // A database with a passphrase that comes from another computer.
    await createDatabase(app, page, join(dir, 'enc.db'))
    await importCase(app, page, 'gamma')
    await open('a')
    for (const suffix of ['', '.varlens-recovery.json']) {
      copyFileSync(join(dir, `enc.db${suffix}`), join(dir, `moved.db${suffix}`))
    }
    await app.evaluate(() => {
      const fs = process.getBuiltinModule('fs')
      const rename = fs.renameSync
      fs.renameSync = (from, to) => {
        if (/key.*\.json$/i.test(String(to))) throw new Error('EPERM: operation not permitted')
        rename(from, to)
      }
    })
    await stubOpenDialog(app, join(dir, 'moved.db'))
    await pickDatabase(page, 'Open...')
    await page.locator('.v-dialog input[type=password]').fill(PASSPHRASE)
    await page.keyboard.press('Enter')

    await expect(page.getByTestId('database-picker')).toContainText('moved.db')
    await expect(page.locator('.v-snackbar')).toContainText('could not be stored')
    await expect(page.locator('.v-dialog input[type=password]:visible')).toHaveCount(0)
    await expect(page.locator('.v-navigation-drawer')).toContainText('gamma')
    await expect(page.locator('.v-navigation-drawer')).not.toContainText('alpha')
    const info = await page.evaluate(() => window.api.database.info())
    expect(info).toMatchObject({ path: join(dir, 'moved.db') })

    // The page writes into the one it shows.
    await page.evaluate(async (id) => {
      const answer = await window.api.caseComments.create(id, 'Clinical Note', 'for gamma')
      if ('code' in answer) throw new Error(answer.message)
    }, caseId)
  })
})

test.describe('a database server that does not answer', () => {
  let server: Server
  const sockets: Socket[] = []

  test.beforeAll(async () => {
    process.env.VARLENS_POSTGRES_PROFILE_SECRET_STORE = 'insecure-local'
    server = createServer((socket) => void sockets.push(socket))
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  })

  test.afterAll(() => {
    delete process.env.VARLENS_POSTGRES_PROFILE_SECRET_STORE
    for (const socket of sockets) socket.destroy()
    server.close()
  })

  /** Alpha is shown, and the server is asked to open its database. */
  async function openSilentServer(page: Page): Promise<void> {
    const { port } = server.address() as { port: number }
    const saved = await page.evaluate(
      async (serverPort) =>
        window.api.database.postgresProfileSave({
          name: 'Silent server',
          host: '127.0.0.1',
          port: serverPort,
          database: 'none',
          username: 'nobody',
          schema: 'public',
          sslMode: 'disable',
          poolMax: 2,
          connectionTimeoutMillis: 60_000,
          statementTimeoutMs: 60_000,
          lockTimeoutMs: 60_000,
          idleInTransactionSessionTimeoutMs: 60_000,
          secrets: { password: 'synthetic' }
        }),
      port
    )
    expect(saved).toMatchObject({ name: 'Silent server' })
    await page.reload()
    await page.locator('.v-navigation-drawer').getByText('alpha').first().click()
    await page.locator('.v-data-table tbody tr').first().waitFor()

    await page.getByTestId('database-picker').click()
    const connect = 'Connect PostgreSQL workspace Silent server'
    await page.getByRole('button', { name: connect, exact: true }).click()
  }

  test('need not be waited for: the old database goes on', async () => {
    test.setTimeout(150_000)
    await withTwoDatabases(async ({ page, caseId }) => {
      await openSilentServer(page)
      const dialog = page.getByTestId('database-switch-dialog')
      await expect(dialog).toContainText('Opening Silent server')
      // With the mouse itself: `click()` takes the dialog for inert, like the page around it.
      const cancel = (await dialog.getByRole('button', { name: 'Cancel' }).boundingBox())!
      await page.mouse.click(cancel.x + cancel.width / 2, cancel.y + cancel.height / 2)
      await expect(dialog).toHaveCount(0)
      await expect(page.getByTestId('database-picker')).toContainText('a.db')

      // Alpha can be worked on at once.
      await page.locator('.v-data-table tbody tr').first().locator('td').nth(4).click()
      const comment = page.locator('.comment-block').filter({ hasText: 'Case Comment' })
      await comment.locator('.editable-text').click()
      await page.keyboard.type('goes on')
      await page.keyboard.press('Tab')
      await expect.poll(() => storedComments(page, caseId)).toEqual(['goes on'])
      // And another database can be opened.
      await pickDatabase(page, 'b.db')
      await expect(page.getByTestId('database-picker')).toContainText('b.db')
    })
  })

  test('is no longer asked by a page that is loaded again', async () => {
    test.setTimeout(150_000)
    await withTwoDatabases(async ({ page, caseId }) => {
      await openSilentServer(page)
      await expect(page.getByTestId('database-switch-dialog')).toContainText('Opening Silent server')
      await page.reload()
      await expectPageAndMainAgree(page, 'a.db', caseId)
    })
  })
})

test('an opening that begins late does not surprise a page that was loaded again', async () => {
  test.setTimeout(150_000)
  await withTwoDatabases(async ({ app, page, caseId }) => {
    await slowDown(app, 'database:open', 4000)
    await pickDatabase(page, 'b.db')
    await expect(page.getByTestId('database-switch-dialog')).toContainText('Opening b.db')
    await page.reload()
    await page.waitForTimeout(5000)
    await expectPageAndMainAgree(page, 'a.db', caseId)
  })
})
