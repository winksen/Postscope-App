import { expect, test } from '@playwright/test'
import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
// @ts-expect-error plain ES module without type declarations
import { childEnv } from '../scripts/runBounded.mjs'

// The project library needs a team deployment: proxy identity, a project and two revisions of one collection.
const PORT = Number(process.env.E2E_LIBRARY_PORT ?? 3197)
const BASE = `http://127.0.0.1:${PORT}`
const ADMIN = { 'X-Auth-Request-Email': 'admin@example.com' }
const DEV = { 'X-Auth-Request-Email': 'dev@example.com' }
let server: ChildProcess
let data: string
let projectId = ''
let searchId = ''

const collection = (name: string, host: string) =>
  JSON.stringify({
    info: { name, schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' },
    item: [{ name: 'Get status', request: { method: 'GET', url: `https://${host}/status`, description: 'Status.' } }],
  })

test.beforeAll(async ({ request }) => {
  data = fs.mkdtempSync(path.join(os.tmpdir(), 'postscope-e2e-library-'))
  server = spawn(process.execPath, ['dist-node/server.js'], {
    env: childEnv({
      PORT: String(PORT),
      HOST: '127.0.0.1',
      LOGGING_MODE: 'on',
      PUBLIC_LANDING_PAGE: 'false',
      DATA_DIR: data,
      TRUST_PROXY: 'true',
      TRUSTED_USER_HEADER: 'X-Auth-Request-Email',
      TRUSTED_PROXY_PEERS: '127.0.0.1,::1',
      TEAM_ADMINS: 'admin@example.com',
      LOG_LEVEL: 'error',
    }),
    stdio: 'ignore',
  })
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const ready = await request.get(`${BASE}/api/health`).then(
      (response) => response.ok(),
      () => false
    )
    if (ready) break
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  const project = await (await request.post(`${BASE}/api/projects`, { headers: ADMIN, data: { name: 'Payments' } })).json()
  await request.put(`${BASE}/api/projects/${project.id}/members`, {
    headers: ADMIN,
    data: { subject: 'dev@example.com', role: 'contributor' },
  })
  const first = await (
    await request.post(`${BASE}/api/collections?project=${project.id}`, {
      headers: DEV,
      data: { rawJson: collection('Billing legacy', 'old.billing.example.com'), name: 'Billing' },
    })
  ).json()
  await request.post(`${BASE}/api/collections?project=${project.id}`, {
    headers: DEV,
    data: { rawJson: collection('Billing current', 'billing.example.com'), name: 'Billing', collectionId: first.collectionId },
  })
  projectId = project.id
  searchId = (
    await (
      await request.post(`${BASE}/api/collections?project=${project.id}`, {
        headers: DEV,
        data: { rawJson: collection('Search service', 'search.example.com'), name: 'Search' },
      })
    ).json()
  ).id
  await request.put(`${BASE}/api/collections/${first.id}/tags?project=${project.id}`, {
    headers: DEV,
    data: { tags: ['payments', 'prod'] },
  })
})

test.afterAll(() => {
  server?.kill()
  try {
    fs.rmSync(data, { recursive: true, force: true })
  } catch {
    /* the database may still be closing; the temporary folder is cleaned by the system */
  }
})

test('a teammate finds a tagged collection and opens an older revision with the keyboard', async ({ page }) => {
  await page.setExtraHTTPHeaders(DEV)
  await page.goto(`${BASE}/library`)
  await expect(page.getByRole('heading', { name: 'Project library' })).toBeVisible()
  await expect(page.getByText('2 collections')).toBeVisible()

  await page.getByLabel('Filter by tag').fill('payments')
  await expect(page.getByText('1 collection', { exact: true })).toBeVisible()
  const row = page.getByRole('row', { name: /Billing/ })
  await expect(row).toBeVisible()
  await expect(row).toContainText('2 of 2')

  // Keyboard only: focus the row, show its history with the right arrow, tab to the older revision and press Enter.
  await row.focus()
  await page.keyboard.press('ArrowRight')
  await expect(page.getByText(/Revision 1: .* by dev@example.com, from upload/)).toBeVisible()
  await page.getByRole('button', { name: 'Open revision 1' }).focus()
  await page.keyboard.press('Enter')

  await expect(page.getByRole('navigation', { name: 'Pages' })).toBeVisible()
  await expect(page.getByText('Billing legacy').first()).toBeVisible()
})

test('empty and unauthorized states say what to do next', async ({ page }) => {
  await page.setExtraHTTPHeaders(DEV)
  await page.goto(`${BASE}/library`)
  await page.getByLabel('Search collections by name').fill('nothing matches this')
  await expect(page.getByText('No collection matches. Clear the search or the tag.')).toBeVisible()

  await page.setExtraHTTPHeaders({ 'X-Auth-Request-Email': 'stranger@example.com' })
  await page.goto(`${BASE}/library`)
  await expect(
    page.getByText('You are not a member of any project. Ask a project administrator to add you, then reload this page.')
  ).toBeVisible()
})

test('a concurrent tag change is reported and the person decides what to keep', async ({ page, request }) => {
  await page.setExtraHTTPHeaders(DEV)
  await page.goto(`${BASE}/library`)
  await expect(page.getByRole('heading', { name: 'Project library' })).toBeVisible()
  const row = page.getByRole('row', { name: /^Search,/ })
  await row.getByRole('button', { name: 'Tags' }).click()
  await page.getByLabel('Tags, separated by commas').fill('mine')

  // Another teammate tags the same collection while this page is open.
  const theirs = await request.put(`${BASE}/api/collections/${searchId}/tags?project=${projectId}`, {
    headers: ADMIN,
    data: { tags: ['theirs'] },
  })
  expect(theirs.ok()).toBe(true)

  await row.getByRole('button', { name: 'Save tags' }).click()
  const alert = page.getByRole('alert').filter({ hasText: 'Someone else changed' })
  await expect(alert).toContainText('Its tags are now theirs')
  await alert.getByRole('button', { name: 'Save my tags anyway' }).click()
  await expect(alert).toHaveCount(0)
  await expect(page.getByRole('row', { name: /^Search,/ })).toContainText('mine')
})

test('an administrator edits, validates and publishes the project policy', async ({ page }) => {
  await page.setExtraHTTPHeaders(ADMIN)
  await page.goto(`${BASE}/policy`)
  await expect(page.getByRole('heading', { name: 'Project policy' })).toBeVisible()

  // A file with an unknown rule is never loaded, and the reasons are listed.
  await page.getByLabel('Import a .postscope.json file').setInputFiles({
    name: 'bad.postscope.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify({ disabledRules: ['NOT_A_RULE'] })),
  })
  await expect(page.getByRole('alert')).toContainText('NOT_A_RULE')
  await expect(page.getByRole('button', { name: 'Publish' })).toBeDisabled()

  // Structured edits show what would change, and publishing is explicit.
  await page.getByLabel('Filter rules').fill('GET_WITH_BODY')
  await page.getByLabel('Switch off GET_WITH_BODY').check()
  await expect(page.getByRole('list', { name: 'Change summary' })).toContainText('Switches off GET_WITH_BODY')
  await page.getByRole('button', { name: 'Publish' }).click()
  await expect(page.getByText('Published version 1.')).toBeVisible()
  await expect(page.getByText('Version 1 is published.')).toBeVisible()
})
