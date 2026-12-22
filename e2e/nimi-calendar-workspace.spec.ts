import { test, expect } from '@playwright/test'
import { clearState, seedStoreCalendars, STORAGE_KEYS } from './fixtures/localstorage'

test('keeps a legacy Nimi calendar private while local changes survive a reload', async ({ page }) => {
  await clearState(page)
  await seedStoreCalendars(page, [{ id: 'private', name: 'Private calendar' }])
  await page.addInitScript(() => {
    localStorage.setItem('calino-nimi-workspace-owner', 'connection-1')
  })
  await page.goto('/week')
  const section = page.locator('[data-component="calendar-section-toggle"]')
  const local = page.locator('[data-component="calendar-visibility-toggle"][data-calendar-id="default"]')
  await section.click()
  await expect(local).toBeChecked()
  await expect(page.getByText('Private calendar')).toHaveCount(0)
  await local.uncheck()
  await page.reload()
  if ((await section.getAttribute('aria-expanded')) !== 'true') await section.click()
  await expect(local).not.toBeChecked()
  await expect(page.getByText('Private calendar')).toHaveCount(0)
  const stored = await page.evaluate((key) => localStorage.getItem(key), STORAGE_KEYS.calendar)
  expect(stored).toContain('Private calendar')
})
