import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { MIGRATIONS, SCHEMA_VERSION, SchemaError, openMetadataStore, type Migration } from '../server/metadataStore'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'postscope-meta-'))
let counter = 0
const fresh = () => path.join(dir, `db-${(counter += 1)}`, 'postscope.db')

const kv: Migration = {
  version: 1,
  up(tx) {
    tx.run('CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)')
  },
}

test('a new database is created at the newest schema version and keeps its data across opens', () => {
  const file = fresh()
  const first = openMetadataStore(file)
  assert.equal(first.schemaVersion(), SCHEMA_VERSION)
  first.transaction((tx) => tx.run("INSERT INTO meta (key, value) VALUES ('a', '1')"))
  first.close()
  const second = openMetadataStore(file)
  assert.equal(second.schemaVersion(), SCHEMA_VERSION)
  assert.equal(second.transaction((tx) => tx.get<{ value: string }>("SELECT value FROM meta WHERE key = 'a'"))?.value, '1')
  second.close()
})

test('a transaction commits everything or nothing', () => {
  const store = openMetadataStore(fresh(), [kv])
  store.transaction((tx) => tx.run("INSERT INTO kv VALUES ('keep', '1')"))
  assert.throws(
    () =>
      store.transaction((tx) => {
        tx.run("INSERT INTO kv VALUES ('lost', '2')")
        tx.run("INSERT INTO kv VALUES ('keep', 'duplicate')")
      }),
    /UNIQUE|constraint/i
  )
  assert.deepEqual(
    store.transaction((tx) => tx.all<{ k: string }>('SELECT k FROM kv ORDER BY k')).map((row) => row.k),
    ['keep']
  )
  assert.throws(() =>
    store.transaction(() => {
      throw new Error('boom')
    })
  )
  assert.equal(store.transaction((tx) => tx.all('SELECT * FROM kv')).length, 1, 'the store still works after a rollback')
  store.close()
})

test('migrations run in order, once, and an upgrade keeps existing rows', () => {
  const file = fresh()
  const v1 = openMetadataStore(file, [kv])
  v1.transaction((tx) => tx.run("INSERT INTO kv VALUES ('x', 'y')"))
  v1.close()
  const order: number[] = []
  const migrations: Migration[] = [
    kv,
    {
      version: 2,
      up(tx) {
        order.push(2)
        tx.run('ALTER TABLE kv ADD COLUMN note TEXT')
      },
    },
    {
      version: 3,
      up(tx) {
        order.push(3)
        tx.run("UPDATE kv SET note = 'migrated'")
      },
    },
  ]
  const v3 = openMetadataStore(file, migrations)
  assert.equal(v3.schemaVersion(), 3)
  assert.deepEqual(order, [2, 3])
  assert.deepEqual({ ...v3.transaction((tx) => tx.get('SELECT k, v, note FROM kv') as object) }, { k: 'x', v: 'y', note: 'migrated' })
  v3.close()
  openMetadataStore(file, migrations).close()
  assert.deepEqual(order, [2, 3], 'not run again')
})

test('a failing migration leaves the previous version and no partial change', () => {
  const file = fresh()
  openMetadataStore(file, [kv]).close()
  const broken: Migration = {
    version: 2,
    up(tx) {
      tx.run('ALTER TABLE kv ADD COLUMN half TEXT')
      throw new Error('migration failed')
    },
  }
  assert.throws(() => openMetadataStore(file, [kv, broken]), /migration failed/)
  const store = openMetadataStore(file, [kv])
  assert.equal(store.schemaVersion(), 1)
  assert.ok(!store.transaction((tx) => tx.all<{ name: string }>('PRAGMA table_info(kv)')).some((column) => column.name === 'half'))
  store.close()
})

test('a schema from the future is refused before anything is written', () => {
  const file = fresh()
  openMetadataStore(file).close()
  const raw = new DatabaseSync(file)
  raw.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 5}`)
  raw.close()
  const before = fs.readFileSync(file)
  assert.throws(
    () => openMetadataStore(file),
    (error: unknown) => error instanceof SchemaError && /newer than this PostScope supports/.test(error.message)
  )
  assert.ok(before.equals(fs.readFileSync(file)), 'the file is byte for byte unchanged')
  assert.ok(!fs.existsSync(`${file}-wal`) || fs.statSync(`${file}-wal`).size === 0)
})

test('the team schema rejects unknown roles and orphan memberships', () => {
  const store = openMetadataStore(fresh(), MIGRATIONS)
  store.transaction((tx) => tx.run("INSERT INTO projects (id, name, created_at, created_by) VALUES ('p', 'Name', 1, 'a')"))
  assert.throws(() =>
    store.transaction((tx) =>
      tx.run("INSERT INTO memberships (project_id, actor_id, subject, role, added_at, added_by) VALUES ('p', '', 's', 'owner', 1, 'a')")
    )
  )
  assert.throws(() =>
    store.transaction((tx) =>
      tx.run(
        "INSERT INTO memberships (project_id, actor_id, subject, role, added_at, added_by) VALUES ('missing', '', 's', 'viewer', 1, 'a')"
      )
    )
  )
  assert.throws(
    () => store.transaction((tx) => tx.run("INSERT INTO projects (id, name, created_at, created_by) VALUES ('q', 'NAME', 1, 'a')")),
    /UNIQUE|constraint/i,
    'names are unique ignoring case'
  )
  store.close()
})
