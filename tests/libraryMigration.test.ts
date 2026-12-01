import { after, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'postscope-migrate-'))
process.env.DATA_DIR = path.join(tmpRoot, 'data')
process.env.LOG_LEVEL = 'error'
const libraryDir = path.join(tmpRoot, 'data', 'library')

const store = await import('../server/libraryStore')
const { migrateLegacyLibrary } = await import('../server/libraryMigration')
const { resetProjectStore, projectsFor, roleIn } = await import('../server/projectStore')
const { createActor } = await import('../server/identity')
const { main } = await import('../server/libraryCli')

const KEY = crypto.randomBytes(32).toString('hex')
const body = (name: string) =>
  JSON.stringify({ info: { name }, item: [{ name: 'A', request: { url: `https://${name.replace(/\s/g, '')}.example.com` } }] })

/** A V0.2.15 style library: some plaintext records, then (with a key) some encrypted ones. */
async function legacyLibrary() {
  delete process.env.LIBRARY_ENCRYPTION_KEY
  const ids: string[] = []
  for (const name of ['Plain one', 'Plain two']) ids.push((await store.saveCollection(body(name), name)).id)
  process.env.LIBRARY_ENCRYPTION_KEY = KEY
  for (const name of ['Sealed one', 'Sealed two', 'Sealed three']) ids.push((await store.saveCollection(body(name), name)).id)
  return ids.sort()
}
const files = (dir: string) =>
  fs
    .readdirSync(dir)
    .filter((name) => name.endsWith('.json') && name !== 'migration.json')
    .sort()

beforeEach(() => {
  resetProjectStore()
  store.resetLibraryCache()
  fs.rmSync(path.join(tmpRoot, 'data'), { recursive: true, force: true })
})
after(() => {
  resetProjectStore()
  fs.rmSync(tmpRoot, { recursive: true, force: true })
})

test('a dry run reports the inventory and changes nothing', async () => {
  const ids = await legacyLibrary()
  const before = files(libraryDir)
  const report = await migrateLegacyLibrary({ dryRun: true })
  assert.deepEqual(report.inventory, { records: 5, plaintext: 2, encrypted: 3, unreadable: [] })
  assert.equal(report.copied, 0)
  assert.equal(report.project, null)
  assert.deepEqual(files(libraryDir), before)
  assert.ok(!fs.existsSync(path.join(libraryDir, 'projects')))
  assert.ok(!fs.existsSync(path.join(tmpRoot, 'data', 'library-backup')))
  assert.equal(ids.length, 5)
})

test('plaintext and encrypted records migrate with the same ids, counts and bytes, and originals stay until finalized', async () => {
  const ids = await legacyLibrary()
  await assert.rejects(migrateLegacyLibrary({}), /--owner/)
  const report = await migrateLegacyLibrary({ owner: 'Owner@Example.com' })
  assert.equal(report.complete, true)
  assert.equal(report.copied, 5)
  assert.equal(report.verified, 5)
  assert.equal(report.contentChecked, 5, 'every record read back through the library, encrypted ones with the key')
  assert.deepEqual(report.conflicts, [])
  assert.deepEqual(report.failed, [])
  const target = path.join(libraryDir, 'projects', report.project!.id)
  assert.deepEqual(
    files(target),
    ids.map((id) => `${id}.json`)
  )
  for (const id of ids)
    assert.ok(fs.readFileSync(path.join(libraryDir, `${id}.json`)).equals(fs.readFileSync(path.join(target, `${id}.json`))), id)
  assert.equal(files(libraryDir).length, 5, 'originals are still in place')
  // Backup with a manifest.
  const manifest = JSON.parse(fs.readFileSync(path.join(report.backupDir!, 'manifest.json'), 'utf8'))
  assert.equal(manifest.files.length, 5)
  // Ownership.
  const owner = createActor('proxy', 'owner@example.com')
  assert.equal(await roleIn(owner, report.project!.id), 'admin')
  assert.equal((await projectsFor(owner)).length, 1)
  // Encrypted payloads stay encrypted on disk and plaintext content is not leaked into them.
  const sealed = fs.readFileSync(
    path.join(target, `${ids.find((id) => !fs.readFileSync(path.join(libraryDir, `${id}.json`), 'utf8').includes('rawJson'))}.json`),
    'utf8'
  )
  assert.ok(!sealed.includes('example.com'))
  // Running again changes nothing; finalize moves the originals aside.
  const again = await migrateLegacyLibrary({ owner: 'owner@example.com' })
  assert.equal(again.copied, 0)
  assert.equal(again.alreadyMigrated, 5)
  const done = await migrateLegacyLibrary({ owner: 'owner@example.com', finalize: true })
  assert.equal(done.finalized, true)
  assert.equal(files(libraryDir).length, 0)
  assert.equal(files(path.join(libraryDir, 'legacy-migrated')).length, 5)
  assert.equal(files(target).length, 5)
})

test('an interrupted migration resumes without duplicates, or the CLI reports it', async () => {
  const ids = await legacyLibrary()
  await assert.rejects(migrateLegacyLibrary({ owner: 'owner@example.com', stopAfter: 2 }), /interrupted/)
  const journal = JSON.parse(fs.readFileSync(path.join(libraryDir, 'migration.json'), 'utf8'))
  assert.equal(journal.state, 'copying')
  assert.equal(journal.done.length, 2)
  const resumed = await migrateLegacyLibrary({ owner: 'owner@example.com' })
  assert.equal(resumed.complete, true)
  assert.equal(resumed.copied, 3)
  assert.equal(resumed.alreadyMigrated, 2)
  assert.equal(files(path.join(libraryDir, 'projects', resumed.project!.id)).length, ids.length, 'no duplicate records')
  assert.equal(fs.readdirSync(path.join(tmpRoot, 'data', 'library-backup')).length, 1, 'the backup was made once')
})

test('an unreadable file or a conflicting copy stops the migration before anything is final', async () => {
  const ids = await legacyLibrary()
  fs.writeFileSync(path.join(libraryDir, '11111111-1111-4111-8111-111111111111.json'), '{not json')
  const blocked = await migrateLegacyLibrary({ owner: 'owner@example.com' })
  assert.equal(blocked.complete, false)
  assert.equal(blocked.failed[0].id, '11111111-1111-4111-8111-111111111111')
  assert.ok(!fs.existsSync(path.join(libraryDir, 'projects')))
  fs.rmSync(path.join(libraryDir, '11111111-1111-4111-8111-111111111111.json'))
  // A different record already sits in the target under the same id.
  const first = await migrateLegacyLibrary({ owner: 'owner@example.com', stopAfter: 1 }).catch(() => null)
  assert.equal(first, null)
  const project = (await projectsFor(createActor('proxy', 'owner@example.com')))[0].project
  const clash = path.join(libraryDir, 'projects', project.id, `${ids[1]}.json`)
  fs.writeFileSync(clash, '{"different":true}')
  const conflicted = await migrateLegacyLibrary({ owner: 'owner@example.com' })
  assert.deepEqual(conflicted.conflicts, [ids[1]])
  assert.equal(conflicted.complete, false)
})

test('the command line shows a dry run and a real run', async () => {
  await legacyLibrary()
  const written: string[] = []
  const original = process.stdout.write.bind(process.stdout)
  process.stdout.write = ((chunk: string) => (written.push(String(chunk)), true)) as typeof process.stdout.write
  try {
    assert.equal(await main(['migrate', '--dry-run']), 0)
    assert.equal(await main(['migrate']), 2, 'owner is required')
    assert.equal(await main(['migrate', '--owner', 'owner@example.com']), 0)
  } finally {
    process.stdout.write = original
  }
  const output = written.join('')
  assert.match(output, /Dry run: 5 record\(s\) found \(2 plaintext, 3 encrypted, 0 unreadable\)/)
  assert.match(output, /5 copied, 0 already there, 5 verified, 5 read back, 0 conflicts, 0 failed/)
  assert.match(output, /Originals were left in place/)
})
