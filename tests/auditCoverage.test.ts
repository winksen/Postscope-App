import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'postscope-audit-'))
Object.assign(process.env, { DATA_DIR: dataDir, LOG_LEVEL: 'error', LIBRARY_MAX_ITEMS: '1' })

const { authorize } = await import('../server/permissions')
const { auditLogPath } = await import('../server/auditLog')
const { saveCollection, pruneLibrary, resetLibraryCache } = await import('../server/libraryStore')
const { resetProjectStore } = await import('../server/projectStore')

after(() => {
  resetProjectStore()
  resetLibraryCache()
  fs.rmSync(dataDir, { recursive: true, force: true })
})

const events = () =>
  fs
    .readFileSync(auditLogPath(), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))

test('a refused action is recorded with the actor and the action, nothing else', async () => {
  const actor = { id: 'act_test', subject: 'eve@example.com' } as Parameters<typeof authorize>[0]
  await assert.rejects(() => authorize(actor, 'prj_0000000000000000', 'membership.write'), /Project not found/)
  const denied = events().find((event) => event.action === 'denied')
  assert.equal(denied.target, 'membership.write')
  assert.equal(denied.user, 'eve@example.com')
})

test('automatic retention records each removal and no content', async () => {
  const body = (name: string) => JSON.stringify({ info: { name }, item: [{ name: 'A', request: { url: 'https://sentinel.example' } }] })
  await saveCollection(body('one'), 'one', Date.now() - 1000)
  await saveCollection(body('two'), 'two')
  await pruneLibrary()
  assert.ok(events().some((event) => event.action === 'retention.prune' && event.actor === 'system'))
  assert.ok(!fs.readFileSync(auditLogPath(), 'utf8').includes('sentinel'))
})
