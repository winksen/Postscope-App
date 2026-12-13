import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import yaml from 'js-yaml'
import { runInit } from '../cli/init'
import { checkAnswers, GATES, planSetup, PLATFORMS, type SetupAnswers } from '../src/lib/onboarding'
import { parseProjectConfig } from '../src/lib/projectConfig'

const answers = (change: Partial<SetupAnswers> = {}): SetupAnswers => ({
  platform: 'github',
  path: 'api collections',
  gate: 'critical',
  codeScanning: true,
  version: 'v0.5.38',
  ...change,
})

test('every platform and gate produces YAML that parses and a policy that validates', () => {
  for (const platform of PLATFORMS)
    for (const gate of GATES) {
      const [ci, policy] = planSetup(answers({ platform, gate })).files
      assert.ok(yaml.load(ci.content), `${platform} ${gate}`)
      assert.ok(ci.content.includes('v0.5.38'))
      assert.deepEqual(parseProjectConfig(JSON.parse(policy.content)).errors, [])
    }
})

test('a private GitHub repository gets HTML and JUnit reports and no code scanning permission', () => {
  const plan = planSetup(answers({ codeScanning: false }))
  assert.ok(!plan.files[0].content.includes('upload-sarif'))
  assert.match(plan.files[0].content, /html-output: postscope\.html/)
  assert.match(fs.readFileSync('action.yml', 'utf8'), /--report "html=\$INPUT_HTML"/)
  assert.deepEqual(plan.permissions, ['contents: read'])
})

test('unsafe answers are refused', () => {
  for (const change of [{ path: '../x' }, { path: '/etc' }, { path: 'a"; rm -rf' }, { version: 'main' }])
    assert.ok(checkAnswers(answers(change)).length, JSON.stringify(change))
})

test('init previews by default, writes on request and never replaces a file', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ps-init-'))
  assert.match(runInit(['--platform', 'gitlab'], '0.5.38', root).output, /--- \.gitlab-ci\.postscope\.yml/)
  assert.deepEqual(fs.readdirSync(root), [])
  fs.writeFileSync(path.join(root, '.postscope.json'), '{"disabledRules":[]}')
  const written = runInit(['--platform', 'gitlab', '--write'], '0.5.38', root)
  assert.match(written.output, /Kept \.postscope\.json/)
  assert.equal(fs.readFileSync(path.join(root, '.postscope.json'), 'utf8'), '{"disabledRules":[]}')
  fs.rmSync(root, { recursive: true, force: true })
})
