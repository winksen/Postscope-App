import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'postscope-legacy-team-'))
process.env.DATA_DIR = path.join(tmpRoot, 'data')
process.env.LOG_LEVEL = 'error'
const { projectsFor, isOrgAdmin, bootstrapStatus, resetProjectStore } = await import('../server/projectStore')
const { createActor } = await import('../server/identity')

test('projects.json from V0.3.18 to V0.3.23 is imported once and kept as a backup', async () => {
  const team = path.join(process.env.DATA_DIR as string, 'team')
  fs.mkdirSync(team, { recursive: true })
  const alice = createActor('proxy', 'alice@example.com')
  fs.writeFileSync(
    path.join(team, 'projects.json'),
    JSON.stringify({
      version: 1,
      orgAdmins: [{ actorId: alice.id, subject: 'alice@example.com', claimedAt: 5 }],
      bootstrapClaimedAt: 5,
      projects: [{ id: 'prj_00000000000000aa', name: 'Old project', createdAt: 1, createdBy: alice.id }],
      memberships: [
        {
          projectId: 'prj_00000000000000aa',
          actorId: alice.id,
          subject: 'alice@example.com',
          role: 'admin',
          addedAt: 1,
          addedBy: alice.id,
        },
      ],
    })
  )
  assert.deepEqual(
    (await projectsFor(alice)).map((entry) => [entry.project.name, entry.role]),
    [['Old project', 'admin']]
  )
  assert.equal(await isOrgAdmin(alice), true)
  assert.equal((await bootstrapStatus()).claimed, true)
  assert.ok(fs.existsSync(path.join(team, 'projects.json.migrated')))
  assert.ok(!fs.existsSync(path.join(team, 'projects.json')))
  resetProjectStore()
  assert.deepEqual(
    (await projectsFor(alice)).map((entry) => entry.project.name),
    ['Old project'],
    'still there after a restart, from the database'
  )
  resetProjectStore()
  fs.rmSync(tmpRoot, { recursive: true, force: true })
})
