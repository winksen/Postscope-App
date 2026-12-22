import AxeBuilder from '@axe-core/playwright'
import { expect, test, type Page } from '@playwright/test'
import path from 'node:path'
import { pagesNav, settleStyles } from './helpers'

// A loaded collection is compared with an OpenAPI description on the dashboard. The result is shown in the panel only:
// it is not saved anywhere and a reload starts without it.

const COLLECTION = path.resolve('tests/fixtures/openapi/petstore.postman_collection.json')
const SPEC = path.resolve('tests/fixtures/openapi/petstore.yaml')
const SERVER = 'https://api.example.com/v1'

async function openCollection(page: Page) {
  await page.setInputFiles('input[type=file]', COLLECTION)
  await expect(pagesNav(page)).toBeVisible()
}

function panel(page: Page) {
  return page.getByRole('dialog', { name: 'Compare with an API description' })
}

test('compares a collection with an OpenAPI description and keeps nothing', async ({ page }) => {
  await page.goto('/')
  await openCollection(page)
  const findingsBefore = await page
    .getByText(/No findings detected|critical findings need review|warnings \/ /)
    .first()
    .innerText()

  await page.getByRole('button', { name: 'Compare with API description' }).click()
  const dialog = panel(page)
  await expect(dialog).toBeVisible()
  await dialog.getByLabel('Choose an OpenAPI file').setInputFiles(SPEC)
  // Nothing is bound yet: the variable is named.
  await expect(dialog.getByTestId('contract-unbound')).toContainText('{{baseUrl}}')

  await dialog.getByLabel('Base URL for {{baseUrl}}').fill(SERVER)
  await dialog.getByRole('button', { name: 'Compare', exact: true }).click()
  const coverage = dialog.getByTestId('contract-coverage')
  await expect(coverage).toContainText('2 of 3 operations covered')
  await expect(coverage).toContainText('POST /pets')
  const drift = dialog.getByTestId('contract-drift')
  await expect(drift).toContainText('GET /pets/{petId}')
  await expect(drift).toContainText('configured with none')
  await expect(dialog.getByTestId('contract-unbound')).toHaveCount(0)

  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  // The comparison is not a finding: the dashboard reads the same.
  await expect(page.getByText(findingsBefore).first()).toBeVisible()

  // Nothing of the description reached browser storage.
  const stored = await page.evaluate(() => JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }))
  expect(stored).not.toContain('listPets')

  await page.reload()
  await openCollection(page)
  await page.getByRole('button', { name: 'Compare with API description' }).click()
  await expect(panel(page)).toBeVisible()
  await expect(panel(page).getByTestId('contract-coverage')).toHaveCount(0)
  await expect(panel(page).getByText('No API description chosen yet.')).toBeVisible()
})

test('an OpenAPI file opened alone is compared once a collection is loaded', async ({ page }) => {
  await page.goto('/')
  await page.setInputFiles('input[type=file]', SPEC)
  await expect(page.getByText('This is an API description').first()).toBeVisible()
  await expect(pagesNav(page)).toBeHidden()

  // The panel opens over the dashboard as soon as the collection is analyzed (the modal hides the navigation from the
  // accessibility tree, so the dialog itself is what this waits for).
  await page.setInputFiles('input[type=file]', COLLECTION)
  const dialog = panel(page)
  await expect(dialog).toBeVisible()
  await expect(page.locator('main h1', { hasText: 'Collection overview' })).toBeAttached()
  await expect(dialog).toContainText('petstore.yaml')
  await dialog.getByLabel('Base URL for {{baseUrl}}').fill(SERVER)
  await dialog.getByRole('button', { name: 'Compare', exact: true }).click()
  await expect(dialog.getByTestId('contract-coverage')).toContainText('2 of 3 operations covered')
})

test('a collection loaded later starts with an empty panel', async ({ page }) => {
  await page.goto('/')
  await openCollection(page)
  await page.getByRole('button', { name: 'Compare with API description' }).click()
  const dialog = panel(page)
  await dialog.getByLabel('Choose an OpenAPI file').setInputFiles(SPEC)
  await dialog.getByLabel('Base URL for {{baseUrl}}').fill(SERVER)
  await dialog.getByRole('button', { name: 'Compare', exact: true }).click()
  await expect(dialog.getByTestId('contract-coverage')).toBeVisible()
  await page.keyboard.press('Escape')

  await page.getByRole('button', { name: 'New collection' }).click()
  await openCollection(page)
  await expect(dialog).toBeHidden()
  await page.getByRole('button', { name: 'Compare with API description' }).click()
  await expect(dialog.getByText('No API description chosen yet.')).toBeVisible()
  await expect(dialog.getByTestId('contract-coverage')).toHaveCount(0)
})

test('a Swagger 2 document is refused with the parser message', async ({ page }) => {
  await page.goto('/')
  await openCollection(page)
  await page.getByRole('button', { name: 'Compare with API description' }).click()
  const dialog = panel(page)
  await dialog.getByLabel('Choose an OpenAPI file').setInputFiles({
    name: 'old.yaml',
    mimeType: 'application/yaml',
    buffer: Buffer.from('swagger: "2.0"\ninfo:\n  title: Old\n  version: "1"\npaths: {}\n'),
  })
  await expect(dialog.getByRole('alert')).toContainText('Swagger 2.0 (OpenAPI 2) is not supported')
})

for (const colorScheme of ['light', 'dark'] as const) {
  test(`the panel with results has no serious accessibility violations, ${colorScheme} theme`, async ({ page }) => {
    await page.emulateMedia({ colorScheme })
    await page.goto('/')
    await openCollection(page)
    await settleStyles(page)
    await page.getByRole('button', { name: 'Compare with API description' }).click()
    const dialog = panel(page)
    await dialog.getByLabel('Choose an OpenAPI file').setInputFiles(SPEC)
    await dialog.getByLabel('Base URL for {{baseUrl}}').fill(SERVER)
    await dialog.getByRole('button', { name: 'Compare', exact: true }).click()
    await expect(dialog.getByTestId('contract-drift')).toBeVisible()
    const results = await new AxeBuilder({ page }).include('[role=dialog]').analyze()
    const serious = results.violations
      .filter((violation) => violation.impact === 'serious' || violation.impact === 'critical')
      .map((violation) => `${violation.id}: ${violation.nodes[0]?.target.join(' ')}`)
    expect(serious).toEqual([])
  })
}
