import { expect, test, type Page } from '@playwright/test'
import fs from 'node:fs'
import path from 'node:path'
import { BRUNO_UPLOAD_REFUSAL } from '../src/lib/importSelection'
import { goToPage, navigateInApp, pagesNav } from './helpers'

// A Bruno collection folder opens in the web app through the folder input. The fixture is a copy of the shared
// cross-format corpus, so its findings match the Postman export of the same collection.

const BRUNO_DIR = path.resolve('e2e/fixtures/bruno')
const POSTMAN_CORPUS = path.resolve('tests/fixtures/corpus/postman.json')
const FOLDER_INPUT = 'input[type=file][webkitdirectory]'

function copyDir(from: string, to: string) {
  fs.mkdirSync(to, { recursive: true })
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const source = path.join(from, entry.name)
    const target = path.join(to, entry.name)
    if (entry.isDirectory()) copyDir(source, target)
    else fs.copyFileSync(source, target)
  }
}

/** The critical count the dashboard shows for the collection on screen. */
async function criticalCount(page: Page): Promise<number> {
  const text = await page
    .getByText(/\d+ critical findings need review/)
    .first()
    .innerText()
  return Number(/(\d+) critical/.exec(text)?.[1])
}

async function mockConfig(page: Page, loggingMode: 'off' | 'hybrid' | 'on') {
  await page.route('**/api/config', (route) =>
    route.fulfill({
      json: {
        appVersion: 'test',
        loggingMode,
        publicLandingPage: false,
        maxCollectionBytes: 15_000_000,
        libraryAllowDelete: true,
        libraryRedactSecrets: false,
        libraryEncrypted: false,
      },
    })
  )
  await page.route('**/api/collections**', (route) => route.fulfill({ json: [] }))
}

test('opens a Bruno folder', async ({ page }) => {
  await page.goto('/')
  await page.setInputFiles('input[type=file]', POSTMAN_CORPUS)
  await expect(pagesNav(page)).toBeVisible()
  const postmanCritical = await criticalCount(page)
  expect(postmanCritical).toBeGreaterThan(0)

  await page.goto('/')
  await expect(page.getByTestId('data-handling')).toBeVisible()
  await page.setInputFiles(FOLDER_INPUT, BRUNO_DIR)
  await expect(pagesNav(page)).toBeVisible()
  await expect(page.locator('main').getByText('Corpus').first()).toBeVisible()
  expect(await criticalCount(page)).toBe(postmanCritical)
})

test('switches Bruno environment', async ({ page }, testInfo) => {
  const dir = testInfo.outputPath('bruno-environments')
  copyDir(BRUNO_DIR, dir)
  fs.mkdirSync(path.join(dir, 'environments'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'environments', 'local.bru'), 'vars {\n  region: local\n}\n')
  fs.writeFileSync(path.join(dir, 'environments', 'staging.bru'), 'vars {\n  region: staging\n}\n')

  await page.goto('/')
  await page.setInputFiles(FOLDER_INPUT, dir)
  await expect(pagesNav(page)).toBeVisible()
  const picker = page.getByRole('combobox', { name: 'Active environment' })
  await expect(picker).toContainText('local')

  await picker.click()
  await page.getByRole('option', { name: 'staging', exact: true }).click()
  await expect(picker).toContainText('staging')
  // Re-analysis completed: the dashboard is still showing the same collection's findings.
  await expect(page.getByText(/\d+ critical findings need review/).first()).toBeVisible()
  await expect(page.locator('main').getByText('Corpus').first()).toBeVisible()
})

test('asks when a folder has two formats', async ({ page }, testInfo) => {
  const dir = testInfo.outputPath('two-formats')
  copyDir(BRUNO_DIR, dir)
  const postman = JSON.parse(fs.readFileSync(POSTMAN_CORPUS, 'utf8')) as { info: { name: string } }
  postman.info.name = 'Postman twin'
  fs.writeFileSync(path.join(dir, 'corpus.postman_collection.json'), JSON.stringify(postman))

  await page.goto('/')
  await page.setInputFiles(FOLDER_INPUT, dir)
  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible()
  await expect(dialog.getByRole('button', { name: /Bruno collection/ })).toBeVisible()
  await expect(dialog.getByRole('button', { name: /Postman collection/ })).toBeVisible()

  await dialog.getByRole('button', { name: /Bruno collection/ }).click()
  await expect(pagesNav(page)).toBeVisible()
  await expect(page.locator('main').getByText('Corpus').first()).toBeVisible()
  await expect(page.locator('main').getByText('Postman twin')).toHaveCount(0)
})

test('refuses Bruno under forced upload', async ({ page }) => {
  await mockConfig(page, 'on')
  await page.goto('/')
  await expect(page.getByTestId('data-handling')).toBeVisible()
  await page.setInputFiles(FOLDER_INPUT, BRUNO_DIR)
  await expect(page.getByText(BRUNO_UPLOAD_REFUSAL).first()).toBeVisible()
  await expect(pagesNav(page)).toHaveCount(0)
})

async function openBrunoFolder(page: Page) {
  await page.goto('/')
  await page.setInputFiles(FOLDER_INPUT, BRUNO_DIR)
  await expect(pagesNav(page)).toBeVisible()
}

test('a Postman overview shows no format badge', async ({ page }) => {
  await page.goto('/')
  await page.setInputFiles('input[type=file]', POSTMAN_CORPUS)
  await expect(pagesNav(page)).toBeVisible()
  await expect(page.getByTestId('format-notice')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Partial analysis' })).toHaveCount(0)
})

test('shows Bruno format and gaps', async ({ page }) => {
  await openBrunoFolder(page)
  const main = page.locator('main')
  await expect(main.getByText('Bruno collection').first()).toBeVisible()
  const partial = main.getByRole('button', { name: 'Partial analysis' })
  await expect(partial).toBeVisible()
  await expect(partial).toHaveAttribute('aria-expanded', 'false')
  await partial.click()
  await expect(partial).toHaveAttribute('aria-expanded', 'true')
  await expect(main.getByText(/Bruno collection: auth is only partly analyzed/)).toBeVisible()
})

test('evidence points at the file', async ({ page }) => {
  await openBrunoFolder(page)
  await navigateInApp(page, '/security?finding=HARDCODED_AUTH_CREDENTIAL')
  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible()
  const source = dialog.getByTestId('evidence-source')
  await expect(source).toContainText(/billing\/charge\.bru:\d+/)
  await expect(source).not.toContainText('approximate')
  // Line 17 of charge.bru is the bearer token entry.
  await expect(source).toContainText('billing/charge.bru:17')
})

test('approximate location', async ({ page }) => {
  await openBrunoFolder(page)
  // The password is in the JSON body, which has no entry line of its own: the request's method line is shown instead.
  await navigateInApp(page, '/security?finding=HARDCODED_PASSWORD')
  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible()
  const source = dialog.getByTestId('evidence-source')
  await expect(source).toContainText('billing/charge.bru:6')
  await expect(source).toContainText('approximate')
  await expect(source).toContainText('request line')
})

test('offers Bruno downloads', async ({ page }) => {
  await openBrunoFolder(page)
  await goToPage(page, 'Repair')
  await expect(page.getByText('Verified edits')).toBeVisible()
  await expect(page.getByText('billing/charge.bru:13', { exact: true })).toBeVisible()
  // The password in the JSON body is not an exact location, so it stays manual guidance with file:line.
  const manual = page.getByTestId('bruno-manual')
  await expect(manual).toContainText(/billing\/charge\.bru:\d+/)
  await expect(manual).toContainText('PostScope does not edit this kind of location')
  await expect(page.getByRole('button', { name: /sanitized/i })).toHaveCount(0)

  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Download charge.bru' }).click()])
  expect(download.suggestedFilename()).toBe('charge.bru')
  const text = fs.readFileSync((await download.path()) as string, 'utf8')
  expect(text).toContain('X-Api-Key: {{xApiKey}}')
  expect(text).toContain('token: {{token}}')
  expect(text).not.toContain('corpus-live-bearer')
})

const POSTMAN_ONLY = 'Available for Postman collections only.'

test('exports Bruno reports and gates the Postman-only exports', async ({ page }) => {
  await openBrunoFolder(page)
  await page.getByRole('button', { name: 'Export' }).click()
  const menu = page.getByRole('menu')
  await expect(menu.getByTestId('sanitized-unavailable')).toHaveText(POSTMAN_ONLY)
  await expect(menu.getByRole('menuitem', { name: /Sanitized/ })).toHaveCount(0)

  const [sarifDownload] = await Promise.all([page.waitForEvent('download'), menu.getByRole('menuitem', { name: /SARIF/ }).click()])
  expect(sarifDownload.suggestedFilename()).toBe('Corpus.postscope.sarif')
  const sarif = JSON.parse(fs.readFileSync((await sarifDownload.path()) as string, 'utf8')) as {
    runs: {
      results: {
        ruleId: string
        locations: { physicalLocation: { artifactLocation: { uri: string }; region?: { startLine: number } } }[]
      }[]
    }[]
  }
  const bearer = sarif.runs[0].results.find((result) => result.ruleId === 'HARDCODED_AUTH_CREDENTIAL')
  expect(bearer?.locations[0].physicalLocation).toEqual({ artifactLocation: { uri: 'billing/charge.bru' }, region: { startLine: 17 } })

  await page.getByRole('button', { name: 'Export' }).click()
  const [jsonDownload] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('menu').getByRole('menuitem', { name: /JSON/ }).click(),
  ])
  const report = JSON.parse(fs.readFileSync((await jsonDownload.path()) as string, 'utf8')) as {
    collection: { name: string }
    findings: { ruleId: string }[]
  }
  expect(report.collection.name).toBe('Corpus')
  expect(report.findings.some((finding) => finding.ruleId === 'HARDCODED_AUTH_CREDENTIAL')).toBe(true)
})

test('compare is Postman only for a Bruno folder', async ({ page }) => {
  await openBrunoFolder(page)
  await goToPage(page, 'Compare')
  await expect(page.getByTestId('compare-unavailable')).toHaveText(POSTMAN_ONLY)
  await expect(page.getByRole('button', { name: 'Choose older file' })).toHaveCount(0)
})

test('Bruno stays local in hybrid history mode and restores without environments', async ({ page }, testInfo) => {
  const sentinel = 'BRUNO-ENV-SENTINEL-VALUE'
  const dir = testInfo.outputPath('bruno-session')
  copyDir(BRUNO_DIR, dir)
  fs.mkdirSync(path.join(dir, 'environments'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'environments', 'prod.bru'), `vars {\n  token: ${sentinel}\n}\n`)
  fs.writeFileSync(path.join(dir, 'environments', 'staging.bru'), 'vars {\n  region: staging\n}\n')

  const uploads: string[] = []
  await mockConfig(page, 'hybrid')
  await page.route('**/api/collections**', (route) => {
    if (route.request().method() === 'POST') uploads.push(route.request().postData() ?? '')
    return route.fulfill({ json: [] })
  })
  await page.goto('/')
  await page.getByRole('button', { name: 'Save to history' }).click()
  await page.locator('#upload-consent').click()
  await page.locator('#keep-session').click()
  const summary = page.getByTestId('data-handling')
  await expect(summary.locator('[data-row=collection]')).toContainText('Sent to the app server')
  await expect(summary.locator('[data-row=bruno]')).toHaveText('Analyzed in your browser. Bruno collections are not uploaded.')
  await expect(summary.locator('[data-row=refresh]')).toContainText('environment files are kept')
  await expect(summary.locator('[data-row=bruno-refresh]')).toContainText('The collection files are kept in session storage')
  await expect(summary.locator('[data-row=bruno-refresh]')).toContainText('Bruno environments are not kept.')

  await page.setInputFiles(FOLDER_INPUT, dir)
  await expect(pagesNav(page)).toBeVisible()
  await expect(page.getByRole('combobox', { name: 'Active environment' })).toBeVisible()
  expect(uploads, 'nothing is uploaded').toEqual([])
  const save = page.getByRole('button', { name: 'Save to library' })
  await expect(save).toHaveAttribute('aria-disabled', 'true')
  await expect(save).toHaveAccessibleDescription(POSTMAN_ONLY)

  const stored = await page.evaluate(() => window.sessionStorage.getItem('postscope:collection-session'))
  expect(stored).toContain('"format":"bruno"')
  expect(stored).toContain('charge.bru')
  expect(stored).not.toContain(sentinel)
  await expect(page.getByTestId('session-expiry')).toHaveCount(1)

  await page.reload()
  await expect(pagesNav(page)).toBeVisible()
  await expect(page.locator('main').getByText('Corpus').first()).toBeVisible()
  await expect(page.getByText('Bruno environments are not kept for refresh. Open the folder again to use them.')).toBeVisible()
  await expect(page.getByRole('combobox', { name: 'Active environment' })).toHaveCount(0)
  await expect(page.getByText(/Environment:/)).toHaveCount(0)
  await expect(page.getByText(/failed|could not/i)).toHaveCount(0)
  expect(uploads, 'nothing is uploaded after the restore').toEqual([])

  // A second refresh restores the same copy and still explains that the environments were left out.
  await page.reload()
  await expect(pagesNav(page)).toBeVisible()
  await expect(page.getByText('Bruno environments are not kept for refresh. Open the folder again to use them.')).toBeVisible()
  expect(uploads, 'nothing is uploaded after the second restore').toEqual([])
})

test('a kept Bruno copy is refused once the deployment requires uploads', async ({ page }) => {
  await mockConfig(page, 'hybrid')
  await page.goto('/')
  await page.getByRole('button', { name: 'Save to history' }).click()
  await page.locator('#upload-consent').click()
  await page.locator('#keep-session').click()
  await page.setInputFiles(FOLDER_INPUT, BRUNO_DIR)
  await expect(pagesNav(page)).toBeVisible()
  expect(await page.evaluate(() => window.sessionStorage.getItem('postscope:collection-session'))).toContain('"format":"bruno"')

  await page.unroute('**/api/config')
  await mockConfig(page, 'on')
  await page.reload()
  await expect(page.getByText(BRUNO_UPLOAD_REFUSAL).first()).toBeVisible()
  await expect(page.getByTestId('data-handling')).toBeVisible()
  await expect(pagesNav(page)).toHaveCount(0)
  expect(await page.evaluate(() => window.sessionStorage.getItem('postscope:collection-session'))).toBeNull()
})
