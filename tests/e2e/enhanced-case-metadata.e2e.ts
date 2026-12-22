/**
 * E2E test for enhanced case metadata feature
 *
 * Tests the tabbed metadata modal with Comments and Metrics tabs.
 * Uses Playwright's native Electron support on a throwaway profile.
 */

import { test, expect, type ElectronApplication, type Page } from '@playwright/test'
import { PERF_CASE_NAMES, selectCaseByName } from './helpers/perf-fixture'
import { launchSeededApp } from './helpers/seeded-app'

let app: ElectronApplication
let window: Page

test.beforeEach(async () => {
  app = await launchSeededApp('cases')

  window = await app.firstWindow()
  await window.waitForSelector('.v-application', { timeout: 30000 })

  // Dismiss "Research Use Only" disclaimer if it appears
  const disclaimerBtn = window.locator('text=I Understand')
  if ((await disclaimerBtn.count()) > 0) {
    await disclaimerBtn.click()
    await window.waitForTimeout(500)
  }

  await selectCaseByName(window, PERF_CASE_NAMES[0])
})

test.afterEach(async () => {
  await app.close()
})

async function openMetadataModal(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Case details' }).click()
  await expect(page.getByRole('dialog', { name: 'Case Metadata' })).toBeVisible()
}

test.describe('Enhanced Case Metadata', () => {
  test('metadata modal has its tabs (Overview, Comments, Metrics, Data)', async () => {
    // Open the metadata modal
    await openMetadataModal(window)

    const tabs = window.getByRole('dialog', { name: 'Case Metadata' }).locator('.v-tab')
    const tabCount = await tabs.count()
    const tabTexts = await tabs.allTextContents()
    console.log(`Tabs found: ${tabCount}, texts: ${tabTexts}`)

    expect(tabCount).toBe(4)
    expect(tabTexts.some((t) => t.includes('Overview'))).toBeTruthy()
    expect(tabTexts.some((t) => t.includes('Comments'))).toBeTruthy()
    expect(tabTexts.some((t) => t.includes('Metrics'))).toBeTruthy()

    // Test Comments tab
    await tabs.filter({ hasText: 'Comments' }).click()
    await window.waitForTimeout(500)
    expect(await window.locator('text=Add a comment').count()).toBeGreaterThan(0)

    // Test Metrics tab
    await tabs.filter({ hasText: 'Metrics' }).click()
    await window.waitForTimeout(500)
    expect(await window.locator('text=Add a metric').count()).toBeGreaterThan(0)

    // Back to Overview
    await tabs.filter({ hasText: 'Overview' }).click()
    await window.waitForTimeout(500)
  })

  test('can add and see a comment in the Comments tab', async () => {
    await openMetadataModal(window)

    // Go to Comments tab
    await window.locator('.v-tab').filter({ hasText: 'Comments' }).click()
    await window.waitForTimeout(500)

    // Type a comment in the textarea
    const textarea = window.locator('textarea').first()
    await textarea.fill('E2E test comment')
    await window.waitForTimeout(300)

    // Click Add Comment
    await window.locator('button:has-text("Add Comment")').click()
    await window.waitForTimeout(1000)

    // Verify the comment appears
    expect(await window.locator('text=E2E test comment').count()).toBeGreaterThan(0)
  })

  test('can search and select metrics in the Metrics tab', async () => {
    await openMetadataModal(window)

    // Go to Metrics tab
    await window.locator('.v-tab').filter({ hasText: 'Metrics' }).click()
    await window.waitForTimeout(500)

    // Scope selectors within the dialog card
    const dialog = window.locator('.v-dialog .v-card')

    // Click autocomplete and type to search
    const autocomplete = window.getByRole('combobox', { name: 'Add a metric...' })
    await autocomplete.click({ force: true })
    await autocomplete.fill('Height')
    await window.waitForTimeout(500)

    // Select the first suggestion, enter a value and save
    await window.locator('.v-overlay--active [role="option"]').first().click()
    await dialog.getByRole('spinbutton', { name: 'Value (cm)' }).fill('175')
    await dialog.locator('button:has-text("Save")').click()

    await expect(dialog.getByText('175').first()).toBeVisible()
  })
})
