import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'postscope-runbooks-'))
Object.assign(process.env, { LOGGING_MODE: 'hybrid', DATA_DIR: path.join(tmpRoot, 'data'), LOG_LEVEL: 'error' })

const { readiness } = await import('../server/readiness')
const { renderMetrics } = await import('../server/metrics')

after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }))

test('an injected audit fault raises the documented signal and the repair clears it', async () => {
  const audit = path.join(tmpRoot, 'data', 'audit')
  fs.mkdirSync(path.dirname(audit), { recursive: true })
  fs.writeFileSync(audit, 'a file where the audit folder should be')
  assert.equal((await readiness({ fresh: true })).ready, false)
  assert.match(await renderMetrics(), /^postscope_check_ok\{check="audit"\} 0$/m)
  fs.rmSync(audit)
  assert.equal((await readiness({ fresh: true })).ready, true)
})

test('every signal the runbooks alert on is one the server produces', async () => {
  const guide = fs.readFileSync('docs/RUNBOOKS.md', 'utf8')
  const source = fs.readFileSync('server/metrics.ts', 'utf8')
  const named = [...new Set(guide.match(/postscope_[a-z_]+/g))]
  assert.ok(named.length >= 4)
  for (const name of named) assert.ok(source.includes(name), name)
  const { checks } = await readiness({ fresh: true })
  for (const name of Object.keys(checks)) assert.ok(guide.includes(`\`${name}\``), name)
})
