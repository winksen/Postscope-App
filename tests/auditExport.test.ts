import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { exportAudit, verifyAuditExport } from '../server/auditExport'

async function setup() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'postscope-chain-'))
  const audit = path.join(root, 'audit')
  const out = path.join(root, 'out')
  await fs.mkdir(audit)
  const source = path.join(audit, 'library-2026-01.jsonl')
  await fs.writeFile(source, '{"action":"save"}\n{"action":"open"}\n')
  return { root, audit, out, source }
}

test('exports are incremental and verify without the server', async () => {
  const { root, audit, out, source } = await setup()
  const first = await exportAudit(audit, out)
  await fs.appendFile(source, '{"action":"delete"}\n')
  const second = await exportAudit(audit, out)
  assert.deepEqual([first.added, second.added, second.checkpoint.count], [2, 1, 3])
  assert.equal((await exportAudit(audit, out)).added, 0)
  assert.deepEqual(await verifyAuditExport(out, first.checkpoint), [])
  await fs.rm(root, { recursive: true, force: true })
})

test('a changed, missing or rewritten history fails verification', async () => {
  const { root, audit, out, source } = await setup()
  const { checkpoint } = await exportAudit(audit, out)
  const segment = path.join(out, checkpoint.segments[0].file)
  const original = await fs.readFile(segment, 'utf8')

  await fs.writeFile(segment, original.replace('open', 'skip'))
  assert.match((await verifyAuditExport(out))[0], /chain breaks at event 2/)
  await fs.writeFile(segment, `${original.split('\n')[0]}\n`)
  assert.match((await verifyAuditExport(out))[0], /events are missing/)
  await fs.rm(segment)
  assert.match((await verifyAuditExport(out))[0], /is missing/)

  // Rewritten from scratch: consistent on its own, but not with the checkpoint kept elsewhere.
  await fs.writeFile(source, '{"action":"save"}\n{"action":"nothing happened"}\n')
  const forged = path.join(root, 'forged')
  await exportAudit(audit, forged)
  assert.deepEqual(await verifyAuditExport(forged), [])
  assert.match((await verifyAuditExport(forged, checkpoint))[0], /history was rewritten/)
  await fs.rm(root, { recursive: true, force: true })
})
