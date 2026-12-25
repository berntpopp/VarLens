/**
 * Something begun for one database waits for an answer while another one is opened. It
 * must end there: its next step would change the case with the same id in the other one.
 */
import { expect, test, type Page } from '@playwright/test'
import { resolveAppPath } from './helpers/electron-app'
import { stubOpenDialog } from './helpers/seeded-app'
import { pickDatabase, slowDown, withTwoDatabases } from './helpers/two-databases'

/** The names of the cases in the open database, and what is stored for the first. */
const stored = (page: Page, caseId: number): Promise<{ cases: string[]; ids: string[] }> =>
  page.evaluate(async (id) => {
    const cases = (await window.api.cases.list()) as { name: string }[]
    const ids = (await window.api.caseMetadata.listExternalIds(id)) as { id_type: string }[]
    return { cases: cases.map((one) => one.name).sort(), ids: ids.map((one) => one.id_type) }
  }, caseId)

/** All messages from here on. */
async function collectMessages(page: Page): Promise<() => Promise<string[]>> {
  await page.evaluate(() => {
    const texts = new Set<string>()
    new MutationObserver(() => {
      for (const bar of document.querySelectorAll('.v-snackbar .v-snackbar__content')) {
        texts.add(bar.textContent ?? '')
      }
    }).observe(document.body, { childList: true, subtree: true, characterData: true })
    Object.assign(window, { shownMessages: texts })
  })
  return () =>
    page.evaluate(() => [...(window as unknown as { shownMessages: Set<string> }).shownMessages])
}

for (const channel of ['cases:list', 'hpo-data:status']) {
  test(`a case state that waits for ${channel} is saved in its own database, not in the other one`, async () => {
    test.setTimeout(150_000)
    await withTwoDatabases(async ({ app, page, caseId, open }) => {
      await page.locator('input[placeholder^="Gene"]').first().click()
      await page.keyboard.type('SCN1A')
      await page.keyboard.press('Enter')
      const save = page.getByTestId('case-snapshot-save')
      await save.waitFor()
      const messages = await collectMessages(page)
      await slowDown(app, channel, 3000, 'first')
      await save.click()
      await pickDatabase(page, 'b.db')
      await expect(page.getByTestId('database-picker')).toContainText('b.db')
      await page.waitForTimeout(8000)

      expect(await stored(page, caseId)).toEqual({ cases: ['beta'], ids: [] })
      expect(await messages()).toEqual([expect.stringContaining('Switched to b.db')])
      // The switch waited for it, although nothing but reads was on its way.
      await open('a')
      expect((await stored(page, caseId)).ids).toEqual(['_varlens_filter_snapshot'])
    })
  })
}

test('an import of several samples does not go on in the other database', async () => {
  test.setTimeout(150_000)
  await withTwoDatabases(async ({ app, page, caseId, open }) => {
    await stubOpenDialog(app, resolveAppPath('tests/test-data/vcf/edge-cases.vep.vcf.gz'))
    await page.getByRole('button', { name: 'Import data' }).click()
    await page.getByText('One or many files').click()
    const wizard = page.locator('.v-dialog:visible')
    await wizard.locator('.import-source-card').first().click()
    const messages = await collectMessages(page)
    await slowDown(app, 'import:start', 5000, 'first')
    await wizard.getByRole('button', { name: 'Import 3 samples' }).click()
    await wizard.getByRole('button', { name: 'Continue in Background' }).click()
    await expect(page.locator('.import-status-bar')).toBeVisible()
    await page.waitForTimeout(2000)
    await pickDatabase(page, 'b.db')
    await expect(page.getByTestId('database-picker')).toContainText('b.db')

    // The first sample is a case of a.db; nothing runs or waits any more.
    const notice = page.locator('.v-snackbar').filter({ hasText: 'The import stopped' })
    await expect(notice).toContainText('HG005, HG006, HG007')
    await expect(page.locator('.import-status-bar')).toHaveCount(0)
    await page.waitForTimeout(3000)
    expect((await stored(page, caseId)).cases).toEqual(['beta'])
    const failures = (await messages()).filter((text) => !text.includes('Switched to b.db'))
    expect(failures).toHaveLength(1)

    // Another import can be started.
    await page.getByRole('button', { name: 'Import data' }).click()
    await page.getByText('One or many files').click()
    await expect(page.locator('.v-dialog:visible .import-source-card').first()).toBeEnabled()
    await page.keyboard.press('Escape')
    await open('a')
    expect((await stored(page, caseId)).cases).toEqual(['HG005', 'alpha'])
  })
})
