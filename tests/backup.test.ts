import { after, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { BackupError, createBackup, restoreBackup, verifyBackup } from '../server/backup'
import { encryptRecord, keyId, type EncryptionKeys } from '../server/libraryCrypto'
import { MIGRATIONS, SCHEMA_VERSION, openMetadataStore } from '../server/metadataStore'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'postscope-backup-'))
const data = path.join(root, 'data')
process.env.LOG_LEVEL = 'error'

const makeKeys = (): EncryptionKeys => {
  const key = crypto.randomBytes(32)
  return { current: { id: keyId(key), key }, previous: [] }
}
const keys = makeKeys()
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const plain = (name: string) => JSON.stringify({ rawJson: JSON.stringify({ info: { name }, item: [] }), name, savedAt: 1 })

/** An older install: schema version 2 metadata, plaintext and encrypted records, an audit file. */
function fixture() {
  fs.rmSync(data, { recursive: true, force: true })
  const store = openMetadataStore(path.join(data, 'team', 'postscope.db'), MIGRATIONS.slice(0, 2))
  store.transaction((tx) => {
    tx.run("INSERT INTO projects (id, name, created_at, created_by) VALUES ('prj_a', 'Alpha', 1, 'admin')")
    tx.run(
      "INSERT INTO collections (id, project_id, name, created_at, created_by, updated_at) VALUES ('col_1', 'prj_a', 'Billing', 1, 'dev', 1)"
    )
    for (const [n, seq] of [
      [1, 1],
      [2, 2],
    ])
      tx.run(
        "INSERT INTO revisions (id, collection_id, project_id, seq, content_hash, size_bytes, request_count, saved_at, imported_by, source, engine_version, environments) VALUES (?, 'col_1', 'prj_a', ?, 'h', 10, 1, 1, 'dev', '{}', '0.3.0', '[]')",
        id(n),
        seq
      )
  })
  store.close()
  const dir = path.join(data, 'library', 'projects', 'prj_a')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, `${id(1)}.json`), plain('one'))
  fs.writeFileSync(path.join(dir, `${id(2)}.json`), plain('two'))
  fs.writeFileSync(path.join(dir, `${id(3)}.json`), JSON.stringify(encryptRecord(plain('sealed'), id(3), keys.current)))
  fs.mkdirSync(path.join(data, 'audit'), { recursive: true })
  fs.writeFileSync(path.join(data, 'audit', 'library-2026-01.jsonl'), '{"action":"save"}\n')
}

const listing = (dir: string): string[] => {
  const out: string[] = []
  const walk = (current: string, prefix: string) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true }))
      if (entry.isDirectory()) walk(path.join(current, entry.name), `${prefix}${entry.name}/`)
      else out.push(`${prefix}${entry.name}`)
  }
  walk(dir, '')
  return out.sort()
}
const backupDir = () => path.join(root, `backup-${crypto.randomBytes(3).toString('hex')}`)

beforeEach(fixture)
after(() => fs.rmSync(root, { recursive: true, force: true }))

test('a backup of an older, mixed install restores with the same ids and counts', async () => {
  const out = backupDir()
  const manifest = await createBackup({ dataDir: data, outDir: out })
  assert.deepEqual(manifest.counts, { projects: 1, collections: 1, revisions: 2, records: 3, plaintext: 2, encrypted: 1, auditFiles: 1 })
  assert.equal(manifest.schemaVersion, 2)
  assert.deepEqual(manifest.keyIds, [keys.current.id])
  assert.ok(
    !fs.readFileSync(path.join(out, 'manifest.json'), 'utf8').includes(keys.current.key.toString('hex')),
    'key material is never recorded'
  )
  assert.deepEqual(await verifyBackup(out), { ok: true, manifest, problems: [] })

  const target = path.join(root, 'restored')
  const report = await restoreBackup({ backupDir: out, targetDir: target, keys })
  assert.equal(report.needsMigration, true)
  assert.deepEqual(report.counts, manifest.counts)
  assert.deepEqual(
    listing(target),
    listing(data).filter((name) => !/\.db-(wal|shm)$/.test(name)),
    'the same files (the snapshot is one self-contained database file)'
  )
  for (const name of listing(path.join(data, 'library')))
    assert.deepEqual(
      fs.readFileSync(path.join(target, 'library', name)),
      fs.readFileSync(path.join(data, 'library', name)),
      `${name} byte for byte`
    )

  // The restored database opens, upgrades to the current schema and keeps every id.
  const reopened = openMetadataStore(path.join(target, 'team', 'postscope.db'))
  assert.equal(reopened.schemaVersion(), SCHEMA_VERSION)
  const ids = reopened.transaction((tx) => tx.all<{ id: string }>('SELECT id FROM revisions ORDER BY seq').map((row) => row.id))
  reopened.close()
  assert.deepEqual(ids, [id(1), id(2)])
})

test('a dry run checks everything and writes nothing', async () => {
  const out = backupDir()
  await createBackup({ dataDir: data, outDir: out })
  const target = path.join(root, 'dry')
  const report = await restoreBackup({ backupDir: out, targetDir: target, keys, dryRun: true })
  assert.equal(report.dryRun, true)
  assert.ok(!fs.existsSync(target))
  assert.deepEqual(
    fs.readdirSync(root).filter((name) => name.startsWith('dry')),
    []
  )
})

test('a backup can be taken while the metadata database is open', async () => {
  const live = openMetadataStore(path.join(data, 'team', 'postscope.db'))
  live.transaction((tx) => tx.run("INSERT INTO projects (id, name, created_at, created_by) VALUES ('prj_b', 'Bravo', 2, 'admin')"))
  const out = backupDir()
  const manifest = await createBackup({ dataDir: data, outDir: out })
  live.close()
  assert.equal(manifest.counts.projects, 2)
  assert.equal((await verifyBackup(out)).ok, true)
})

test('missing or wrong keys fail before anything is written', async () => {
  const out = backupDir()
  await createBackup({ dataDir: data, outDir: out })
  for (const wrong of [null, makeKeys()]) {
    const target = path.join(root, 'wrong-keys')
    await assert.rejects(restoreBackup({ backupDir: out, targetDir: target, keys: wrong }), (error: unknown) => {
      assert.ok(error instanceof BackupError)
      assert.match(error.problems.join(' '), /key/)
      return true
    })
    assert.ok(!fs.existsSync(target), 'nothing was created')
  }
  // A previous key is enough when the records were sealed with it.
  const rotated: EncryptionKeys = { current: makeKeys().current, previous: [keys.current] }
  await restoreBackup({ backupDir: out, targetDir: path.join(root, 'rotated'), keys: rotated, dryRun: true })
})

test('damaged manifests and payloads are refused', async () => {
  const out = backupDir()
  await createBackup({ dataDir: data, outDir: out })
  const manifestFile = path.join(out, 'manifest.json')
  const good = fs.readFileSync(manifestFile, 'utf8')
  const refuse = async (reason: RegExp) => {
    const report = await verifyBackup(out)
    assert.equal(report.ok, false)
    assert.match(report.problems.join(' '), reason)
    await assert.rejects(restoreBackup({ backupDir: out, targetDir: path.join(root, 'refused'), keys }), BackupError)
    assert.ok(!fs.existsSync(path.join(root, 'refused')))
  }

  fs.writeFileSync(manifestFile, good.slice(0, 40))
  await refuse(/not valid JSON/)
  fs.writeFileSync(manifestFile, good.replace('"records": 3', '"records": 4'))
  await refuse(/integrity/)
  fs.writeFileSync(manifestFile, good.replace('library/projects/prj_a', 'library/../../escape'))
  await refuse(/integrity|outside/)
  fs.writeFileSync(manifestFile, good)

  const record = path.join(out, 'library', 'projects', 'prj_a', `${id(1)}.json`)
  const original = fs.readFileSync(record)
  fs.writeFileSync(record, Buffer.concat([original, Buffer.from(' ')]))
  await refuse(/size|hash/)
  fs.writeFileSync(record, original)

  fs.writeFileSync(path.join(out, 'library', 'projects', 'prj_a', 'extra.json'), '{}')
  await refuse(/not in the manifest/)
  fs.rmSync(path.join(out, 'library', 'projects', 'prj_a', 'extra.json'))
  fs.rmSync(record)
  await refuse(/missing/)
})

test('a restore never overwrites an existing store, and a backup never overwrites a folder', async () => {
  const out = backupDir()
  await createBackup({ dataDir: data, outDir: out })
  const active = path.join(root, 'active')
  fs.mkdirSync(active)
  fs.writeFileSync(path.join(active, 'keep.txt'), 'mine')
  await assert.rejects(restoreBackup({ backupDir: out, targetDir: active, keys }), /not empty/)
  assert.equal(fs.readFileSync(path.join(active, 'keep.txt'), 'utf8'), 'mine')
  await assert.rejects(createBackup({ dataDir: data, outDir: active }), /not empty/)
  await assert.rejects(createBackup({ dataDir: path.join(root, 'nothing-here'), outDir: backupDir() }), /nothing to back up/)
  const empty = path.join(root, 'empty-target')
  fs.mkdirSync(empty)
  await restoreBackup({ backupDir: out, targetDir: empty, keys })
  assert.ok(fs.existsSync(path.join(empty, 'team', 'postscope.db')))
})

test('a snapshot that is not a database is refused', async () => {
  const out = backupDir()
  await createBackup({ dataDir: data, outDir: out })
  const snapshot = path.join(out, 'metadata', 'postscope.db')
  const manifestFile = path.join(out, 'manifest.json')
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'))
  fs.writeFileSync(snapshot, 'not a database at all')
  const entry = manifest.files.find((file: { path: string }) => file.path === 'metadata/postscope.db')
  entry.size = 21
  entry.sha256 = crypto.createHash('sha256').update('not a database at all').digest('hex')
  const { integrity, ...body } = manifest
  void integrity
  manifest.integrity = crypto.createHash('sha256').update(JSON.stringify(body)).digest('hex')
  fs.writeFileSync(manifestFile, JSON.stringify(manifest))
  const report = await verifyBackup(out)
  assert.equal(report.ok, false)
  assert.match(report.problems.join(' '), /cannot be opened|integrity/)
})

test('the command line backs up, verifies and restores', async () => {
  process.env.DATA_DIR = data
  process.env.LIBRARY_ENCRYPTION_KEY = keys.current.key.toString('hex')
  const { main } = await import('../server/libraryCli')
  const out = backupDir()
  const target = path.join(root, 'cli-restored')
  assert.equal(await main(['backup', '--out', out]), 0)
  assert.equal(await main(['verify', out]), 0)
  assert.equal(await main(['restore', out, '--to', target, '--dry-run']), 0)
  assert.ok(!fs.existsSync(target))
  assert.equal(await main(['restore', out, '--to', target]), 0)
  assert.ok(fs.existsSync(path.join(target, 'team', 'postscope.db')))
  assert.equal(await main(['restore', out, '--to', target]), 1, 'a second restore into the same folder is refused')
  assert.equal(await main(['backup']), 2)
  delete process.env.LIBRARY_ENCRYPTION_KEY
  assert.equal(await main(['restore', out, '--to', path.join(root, 'no-key')]), 1)
  const db = new DatabaseSync(path.join(target, 'team', 'postscope.db'), { readOnly: true })
  assert.equal(Number((db.prepare('SELECT COUNT(*) AS n FROM revisions').get() as { n: number }).n), 2)
  db.close()
})
