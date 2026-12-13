import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'postscope-integrity-'))
Object.assign(process.env, { DATA_DIR: dataDir, LOG_LEVEL: 'error' })

const { checkIntegrity } = await import('../server/integrity')
const { resetProjectStore } = await import('../server/projectStore')
const { encryptRecord, keyId } = await import('../server/libraryCrypto')

after(() => {
  resetProjectStore()
  fs.rmSync(dataDir, { recursive: true, force: true })
})

test('torn and missing records are found, quarantined only on request and never removed', async () => {
  const library = path.join(dataDir, 'library')
  const project = path.join(library, 'projects', 'prj_0000000000000001')
  fs.mkdirSync(project, { recursive: true })
  const good = randomUUID()
  const torn = randomUUID()
  const sealed = randomUUID()
  fs.writeFileSync(path.join(library, `${good}.json`), '{"rawJson":"{}"}')
  fs.writeFileSync(path.join(project, `${torn}.json`), '{"rawJson":"{')
  const key = { id: keyId(Buffer.alloc(32, 1)), key: Buffer.alloc(32, 1) }
  fs.writeFileSync(path.join(library, `${sealed}.json`), JSON.stringify(encryptRecord('{}', sealed, key)))

  const dry = await checkIntegrity(library, null)
  assert.equal(dry.checked, 3)
  assert.deepEqual(dry.quarantined, [])
  const kinds = new Map(dry.findings.map((finding) => [finding.id, finding.kind]))
  assert.equal(kinds.get(torn), 'corrupt-record')
  assert.equal(kinds.get(sealed), 'key-unavailable')
  assert.equal(kinds.has(good), false)

  const applied = await checkIntegrity(library, null, { quarantine: true })
  assert.deepEqual(applied.quarantined, [torn])
  assert.ok(fs.existsSync(path.join(library, 'quarantine', 'prj_0000000000000001', `${torn}.json`)))
  // A record whose key is missing is not damaged and stays.
  assert.ok(fs.existsSync(path.join(library, `${sealed}.json`)))
})
