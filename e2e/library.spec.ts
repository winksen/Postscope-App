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
  await request.post(`${BASE}/api/collections?project=${project.id}`, {
    headers: DEV,
    data: { rawJson: collection('Search service', 'search.example.com'), name: 'Search' },
  })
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
