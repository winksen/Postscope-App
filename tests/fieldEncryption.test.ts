import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'postscope-fields-'))
Object.assign(process.env, { DATA_DIR: dataDir, LOG_LEVEL: 'error' })

const { openField, resealFields, sealField } = await import('../server/fieldCrypto')
const { metadataDatabase, resetProjectStore } = await import('../server/projectStore')

const OLD = 'a'.repeat(64)
const NEW = 'b'.repeat(64)
const use = (current?: string, previous?: string) => {
  delete process.env.LIBRARY_ENCRYPTION_KEY
  delete process.env.LIBRARY_ENCRYPTION_KEY_PREVIOUS
  if (current) process.env.LIBRARY_ENCRYPTION_KEY = current
  if (previous) process.env.LIBRARY_ENCRYPTION_KEY_PREVIOUS = previous
}

after(() => {
  use()
  resetProjectStore()
  fs.rmSync(dataDir, { recursive: true, force: true })
})

test('a sealed value is bound to its column and row and fails closed without the key', () => {
  use(OLD)
  const stored = sealField('the reason', 'finding_notes.body', 'n1')
  assert.ok(stored.startsWith('enc:v1:') && !stored.includes('the reason'))
  assert.equal(openField(stored, 'finding_notes.body', 'n1'), 'the reason')
  assert.throws(() => openField(stored, 'finding_notes.body', 'n2'))
  use(NEW)
  assert.throws(() => openField(stored, 'finding_notes.body', 'n1'))
  use()
  assert.throws(() => openField(stored, 'finding_notes.body', 'n1'), /no library encryption key/)
  // Text typed by a person that looks sealed stays text.
  assert.equal(openField(sealField('enc:v1:hello', 'finding_notes.body', 'n3'), 'finding_notes.body', 'n3'), 'enc:v1:hello')
})

test('rotation encrypts plain rows, rewrites old ones and can be interrupted', () => {
  use()
  const store = metadataDatabase()
  store.transaction((tx) => {
    tx.run("INSERT INTO projects (id, name, created_at, created_by) VALUES ('prj_1', 'p', 1, 'a')")
    for (let index = 0; index < 5; index += 1)
      tx.run(
        "INSERT INTO finding_exceptions (id, project_id, state, justification, expires, attachments, requested_by, requested_at) VALUES (?, 'prj_1', 'requested', ?, '2027-01-01', '[]', 'a', 1)",
        `r${index}`,
        `note ${index}`
      )
  })
  const read = () =>
    store.transaction((tx) =>
      tx.all<{ id: string; note: string }>('SELECT id, justification AS note FROM finding_exceptions ORDER BY id').map((row) => ({
        stored: row.note,
        text: openField(row.note, 'finding_exceptions.justification', row.id),
      }))
    )
  const texts = ['note 0', 'note 1', 'note 2', 'note 3', 'note 4']
  use(OLD)
  assert.equal(resealFields(store, { dryRun: true }), 5)
  assert.equal(resealFields(store, { batch: 2 }), 5)
  assert.deepEqual(
    read().map((row) => row.text),
    texts
  )
  // A rotation that stopped half way leaves rows under both keys; both stay readable.
  use(NEW, OLD)
  store.transaction((tx) =>
    tx.run("UPDATE finding_exceptions SET justification = ? WHERE id = 'r0'", sealField('note 0', 'finding_exceptions.justification', 'r0'))
  )
  assert.deepEqual(
    read().map((row) => row.text),
    texts
  )
  assert.equal(resealFields(store), 4)
  use(NEW)
  assert.deepEqual(
    read().map((row) => row.text),
    texts
  )
})
