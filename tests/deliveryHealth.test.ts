import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'postscope-health-'))
Object.assign(process.env, { LOGGING_MODE: 'hybrid', DATA_DIR: path.join(tmpRoot, 'data'), LOG_LEVEL: 'error' })

const { createProject, metadataDatabase, resetProjectStore } = await import('../server/projectStore')
const { deliveryHealth, resetIncidents, sweepIncidents, INCIDENT_AFTER_MS } = await import('../server/deliveryHealth')

after(() => {
  resetProjectStore()
  fs.rmSync(tmpRoot, { recursive: true, force: true })
})

const run = (sql: string, ...values: (string | number)[]) => metadataDatabase().transaction((tx) => tx.run(sql, ...values))

test('a long outage is one incident and one recovery, and a paused destination stays quiet', async () => {
  resetIncidents()
  const actor = { type: 'user' as const, id: 'actor', subject: 'a@example.test', source: 'proxy' as const, groups: [] }
  const { id } = await createProject(actor, 'Health')
  run(
    "INSERT INTO integration_destinations (project_id, id, name, url, paused, created_by, created_at, updated_by, updated_at) VALUES (?, 'ops', 'Ops', 'https://hooks.example.test/x', 0, 'a', 1, 'a', 1)",
    id
  )
  const start = 1_000_000_000_000
  for (let index = 0; index < 5; index += 1)
    run(
      "INSERT INTO outbox (id, project_id, destination, event_id, event_type, payload, state, attempts, next_attempt_at, created_at, updated_at) VALUES (?, ?, 'ops', ?, 'scan', '{}', 'pending', 2, ?, ?, ?)",
      `o${index}`,
      id,
      `e${index}`,
      start + 60_000,
      start,
      start
    )

  assert.equal(deliveryHealth(id, 'ops', false, start + 60_000).state, 'retrying')
  assert.equal(sweepIncidents(start + 60_000).opened.length, 0)
  const later = start + INCIDENT_AFTER_MS
  assert.equal(sweepIncidents(later).opened.length, 1)
  assert.equal(sweepIncidents(later + 60_000).opened.length, 0)
  assert.equal(deliveryHealth(id, 'ops', true, later).state, 'paused')

  // Giving up is still the same incident.
  run("UPDATE outbox SET state = 'dead', updated_at = ?", later)
  assert.equal(sweepIncidents(later + 120_000).opened.length, 0)

  run("UPDATE outbox SET state = 'delivered', delivered_at = ?, updated_at = ? WHERE id = 'o0'", later + 180_000, later + 180_000)
  assert.equal(sweepIncidents(later + 180_000).recovered.length, 1)
  assert.equal(sweepIncidents(later + 240_000).recovered.length, 0)
})
