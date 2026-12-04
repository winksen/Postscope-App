import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { FAKE, kitchenSinkCollection } from './fixtures'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'postscope-repair-'))
after(() => fs.rmSync(tmp, { recursive: true, force: true }))

function cli(...args: string[]) {
  const result = spawnSync(process.execPath, ['--import', 'tsx', 'cli/postscope.ts', ...args], { encoding: 'utf8', cwd: process.cwd() })
  return { code: result.status, stdout: result.stdout, stderr: result.stderr }
}

function source() {
  const file = path.join(tmp, `c-${Math.random().toString(16).slice(2)}.postman_collection.json`)
  fs.writeFileSync(file, JSON.stringify(kitchenSinkCollection(), null, 2))
  return file
}

test('a dry run prints the exact masked changes and writes nothing', () => {
  const file = source()
  const before = fs.readFileSync(file, 'utf8')
  const run = cli('repair', file, '--no-config')
  assert.equal(run.code, 0, run.stderr)
  assert.match(run.stdout, /PostScope repair preview/)
  assert.match(run.stdout, /\/item\/\d+/)
  assert.match(run.stderr, /dry run, no source file was written/)
  assert.equal(fs.readFileSync(file, 'utf8'), before)
  for (const secret of Object.values(FAKE))
    if (typeof secret === 'string' && secret.length >= 8) assert.ok(!run.stdout.includes(secret), 'no secret in the dry run')
})

test('a plan is nonsecret, applies to the file it was made for, and is written to a separate output', () => {
  const file = source()
  const plan = path.join(tmp, 'plan.json')
  const out = path.join(tmp, 'fixed.json')
  assert.equal(cli('repair', file, '--no-config', '--plan', plan).code, 0)
  const text = fs.readFileSync(plan, 'utf8')
  for (const secret of Object.values(FAKE))
    if (typeof secret === 'string' && secret.length >= 8) assert.ok(!text.includes(secret), 'no secret in the plan')
  const parsed = JSON.parse(text)
  assert.equal(parsed.schema, 'postscope-repair-plan')
  assert.match(parsed.input.sha256, /^[0-9a-f]{64}$/)

  const applied = cli('repair', file, '--no-config', '--apply', plan, '--output', out)
  assert.equal(applied.code, 0, applied.stderr)
  assert.match(applied.stderr, /Repair: wrote .* \((verified|incomplete):/)
  const repaired = fs.readFileSync(out, 'utf8')
  assert.notEqual(repaired, fs.readFileSync(file, 'utf8'))
  assert.ok(repaired.startsWith('{\n  "'), 'the source indentation is kept')
  assert.equal(cli('repair', file, '--no-config', '--apply', plan, '--output', out).code, 1, 'an existing output is not overwritten')
  assert.equal(cli('repair', file, '--no-config', '--apply', plan, '--output', out, '--force').code, 0)
})

test('applying a plan to a changed file, over the source, or with a missing plan fails safely', () => {
  const file = source()
  const plan = path.join(tmp, `plan-${Math.random().toString(16).slice(2)}.json`)
  cli('repair', file, '--no-config', '--plan', plan)
  assert.equal(cli('repair', file, '--no-config', '--plan', plan).code, 1, 'a plan is not overwritten without --force')

  assert.equal(cli('repair', file, '--no-config', '--apply', plan, '--output', file).code, 1, 'the source is protected')
  assert.equal(cli('repair', file, '--no-config', '--apply', plan).code, 2, '--apply needs --output')

  const changed = JSON.parse(fs.readFileSync(file, 'utf8'))
  changed.info.name = 'Edited after the plan'
  fs.writeFileSync(file, JSON.stringify(changed, null, 2))
  const out = path.join(tmp, 'never.json')
  const refused = cli('repair', file, '--no-config', '--apply', plan, '--output', out)
  assert.equal(refused.code, 1)
  assert.match(refused.stderr, /input changed since the plan was made/)
  assert.ok(!fs.existsSync(out), 'nothing was written')
  assert.equal(cli('repair', file, '--no-config', '--apply', path.join(tmp, 'missing.json'), '--output', out).code, 2)
})

test('unknown fix ids and manual fixes are refused in a selection', () => {
  const file = source()
  const run = cli('repair', file, '--no-config', '--select', 'not-a-fix')
  assert.equal(run.code, 1)
  assert.match(run.stderr, /unknown or manual fix/)
})
