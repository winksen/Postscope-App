import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { explanationLines, resolveWithOverlays } from '../src/lib/policyOverlay'
import { RULE_LIST, RULES } from '../src/lib/rules'

const [ruleA, ruleB] = RULE_LIST.map((rule) => rule.id)

test('a project cannot weaken an organization minimum', () => {
  const result = resolveWithOverlays({ project: { disabledRules: [ruleA], severityOverrides: { [ruleB]: 'info' } } }, [
    { name: 'org.json', minimums: { requiredRules: [ruleA], severityOverrides: { [ruleB]: 'critical' } } },
  ])
  assert.ok(!result.policy.audit.disabledRules?.includes(ruleA))
  assert.equal(result.policy.audit.severityOverrides?.[ruleB] ?? RULES[ruleB].severity, 'critical')
  assert.equal(result.overruled.length, 2)
  assert.ok(explanationLines(result.explanation).includes(`severity ${ruleB}: critical (minimum from org.json)`))
})

test('an overlay cannot switch off what the deployment requires, or lower its floor', () => {
  const result = resolveWithOverlays({ minimums: { requiredRules: [ruleA], severityOverrides: { [ruleB]: 'critical' } } }, [
    { name: 'loose.json', minimums: { disabledRules: [ruleA], severityOverrides: { [ruleB]: 'info' } } },
  ])
  assert.ok(!result.policy.audit.disabledRules?.includes(ruleA))
  assert.equal(result.policy.audit.severityOverrides?.[ruleB] ?? RULES[ruleB].severity, 'critical')
})

test('every setting names the layer it came from', () => {
  const result = resolveWithOverlays({ deployment: { disabledRules: [ruleA] }, project: { weights: { critical: 30 } } }, [
    { name: 'org.json', defaults: { severityOverrides: { [ruleB]: 'info' } } },
  ])
  const lines = explanationLines(result.explanation)
  assert.ok(lines.includes(`rule ${ruleA}: disabled (deployment)`))
  assert.ok(lines.includes(`severity ${ruleB}: info (org.json)`))
  assert.ok(lines.includes('weight critical: 30 (project)'))
  assert.ok(lines.includes('weight info: 2 (built-in default)'))
})

test('policy explain and its JSON export describe the same resolved policy', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ps-overlay-'))
  fs.writeFileSync(path.join(dir, 'org.json'), JSON.stringify({ minimums: { requiredRules: [ruleA] } }))
  const config = path.join(dir, '.postscope.json')
  fs.writeFileSync(config, JSON.stringify({ extends: ['org.json'], disabledRules: [ruleA] }))
  const run = (...args: string[]) =>
    spawnSync(process.execPath, ['--import', 'tsx', 'cli/postscope.ts', 'policy', 'explain', '--config', config, ...args], {
      encoding: 'utf8',
      timeout: 90_000,
    })
  const text = run()
  const json = run('--json')
  assert.equal(text.status, 0, text.stderr)
  const exported = JSON.parse(json.stdout)
  for (const line of explanationLines(exported.explanation)) assert.ok(text.stdout.includes(line), line)
  assert.ok(text.stdout.includes(`rule ${ruleA}: required (minimum from org.json)`))
  fs.rmSync(dir, { recursive: true, force: true })
})
