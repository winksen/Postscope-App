import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { kitchenSinkCollection } from './fixtures'
import { runAuditDetailed } from '../src/lib/auditor'
import { effectiveAuditOptions } from '../src/lib/auditPreferences'
import { parseCollection } from '../src/lib/parser'
import { POLICY_VERSION, migratePolicyDocument, resolvePolicy, type PolicyLayer } from '../src/lib/policy'
import { parseDeploymentPolicy, parseProjectConfig } from '../src/lib/projectConfig'
import { RULE_LIST } from '../src/lib/rules'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'postscope-policy-'))
after(() => fs.rmSync(tmp, { recursive: true, force: true }))
const [first, second, third] = RULE_LIST.filter((rule) => rule.severity === 'warning').map((rule) => rule.id)

test('layers add up: disabled rules together, the stronger layer wins on severity', () => {
  const { policy } = resolvePolicy({
    deployment: { disabledRules: [first], severityOverrides: { [second]: 'info' } },
    project: { disabledRules: [third], severityOverrides: { [second]: 'critical' } },
    local: { severityOverrides: { [second]: 'info' } },
  })
  assert.deepEqual([...(policy.audit.disabledRules ?? [])].sort(), [first, third].sort())
  assert.equal(policy.audit.severityOverrides?.[second], 'info', 'the local layer is the strongest')
  assert.equal(policy.policyVersion, POLICY_VERSION)
})

test('minimums cannot be weakened by a project, a person or a flag', () => {
  const { policy, overruled } = resolvePolicy({
    deployment: {},
    project: { severityOverrides: { [second]: 'info' }, rulePacks: { disabled: ['iam-pam'] } },
    local: { severityOverrides: { [third]: 'critical' } },
    minimums: { disabledRules: [first], severityOverrides: { [second]: 'critical' }, rulePacks: { enabled: ['iam-pam'] } },
  })
  assert.ok(policy.audit.disabledRules?.includes(first))
  assert.equal(policy.audit.severityOverrides?.[second], 'critical', 'a floor, not a suggestion')
  assert.equal(policy.audit.severityOverrides?.[third], 'critical', 'raising is allowed')
  assert.deepEqual(policy.audit.rulePacks, { enabled: ['iam-pam'] })
  assert.equal(overruled.length, 2)
  assert.match(overruled.join(' '), /iam-pam/)
  // A floor can be raised but never lowered.
  const raised = resolvePolicy({
    local: { severityOverrides: { [second]: 'critical' } },
    minimums: { severityOverrides: { [second]: 'info' } },
  })
  assert.equal(raised.policy.audit.severityOverrides?.[second], 'critical')
  assert.deepEqual(raised.overruled, [])
})

test('browser preferences replace the defaults but never the minimums', () => {
  const server = { disabledRules: [first], severityOverrides: { [second]: 'critical' as const } }
  assert.deepEqual(effectiveAuditOptions(server, null).disabledRules, [first])
  const mine = effectiveAuditOptions(server, { disabledRules: [third] })
  assert.deepEqual(mine.disabledRules, [third], 'the dialog re-enabled the first rule')
  assert.equal(mine.severityOverrides?.[second], undefined)
  const governed = resolvePolicy({ deployment: server, local: { disabledRules: [third], replacesDefaults: true }, minimums: server })
  assert.deepEqual([...(governed.policy.audit.disabledRules ?? [])].sort(), [first, third].sort())
})

test('an unversioned .postscope.json is migrated, and an invalid version fails visibly', () => {
  const legacy = parseProjectConfig({ disabledRules: [first] })
  assert.deepEqual(legacy.errors, [])
  assert.equal(legacy.config.policyVersion, POLICY_VERSION)
  assert.equal(legacy.migratedFrom, 0)
  assert.equal(parseProjectConfig({ policyVersion: 1, disabledRules: [first] }).migratedFrom, undefined)
  assert.match(parseProjectConfig({ policyVersion: 99 }).errors.join(' '), /newer than this PostScope/)
  assert.match(parseProjectConfig({ policyVersion: '1' }).errors.join(' '), /whole number/)
  assert.match(parseProjectConfig({ policyVersion: -1 }).errors.join(' '), /whole number/)
  assert.match(parseProjectConfig({ disabledRules: ['NOT_A_RULE'] }).errors.join(' '), /unknown rule/)
  assert.match(parseProjectConfig({ strictMode: true }).errors.join(' '), /unknown key "strictMode"/)
  assert.match(parseProjectConfig([]).errors.join(' '), /JSON object/)
})

test('migration steps run in order, and a missing or failing step is an error', () => {
  const steps = {
    0: (document: Record<string, unknown>) => ({ ...document, disabledRules: document.ignore ?? [] }),
    1: (document: Record<string, unknown>) => ({ ...document, privacy: { profile: 'external' } }),
  }
  const done = migratePolicyDocument({ ignore: [first] }, steps, 2)
  assert.deepEqual(done.errors, [])
  assert.equal(done.document.policyVersion, 2)
  assert.deepEqual(done.document.disabledRules, [first])
  assert.deepEqual(done.document.privacy, { profile: 'external' })
  assert.match(migratePolicyDocument({ policyVersion: 0 }, { 1: steps[1] }, 2).errors.join(' '), /no migration from policy version 0/)
  const broken = migratePolicyDocument(
    {},
    {
      0: () => {
        throw new Error('bad shape')
      },
    },
    1
  )
  assert.match(broken.errors.join(' '), /failed: bad shape/)
})

test('a deployment policy file has defaults and minimums, and rejects anything else', () => {
  const ok = parseDeploymentPolicy({ defaults: { disabledRules: [first] }, minimums: { severityOverrides: { [second]: 'critical' } } })
  assert.deepEqual(ok.errors, [])
  assert.equal(ok.policy.minimums?.severityOverrides?.[second], 'critical')
  const bad = parseDeploymentPolicy({ minimums: { disabledRules: ['NOPE'], suppressions: [] }, other: 1 })
  assert.match(bad.errors.join(' '), /unknown key "other"/)
  assert.match(bad.errors.join(' '), /minimums: .*unknown rule/)
})

test('the browser path and the CLI give the same findings for the same layers', () => {
  const collection = kitchenSinkCollection()
  const file = path.join(tmp, 'collection.postman_collection.json')
  fs.writeFileSync(file, JSON.stringify(collection))
  const deployment: { defaults: PolicyLayer; minimums: PolicyLayer } = {
    defaults: { disabledRules: [first] },
    minimums: { severityOverrides: { [second]: 'critical' } },
  }
  const project: PolicyLayer = { disabledRules: [third], severityOverrides: { [second]: 'info' } }
  const deploymentFile = path.join(tmp, 'deployment.json')
  const projectFile = path.join(tmp, '.postscope.json')
  fs.writeFileSync(deploymentFile, JSON.stringify(deployment))
  fs.writeFileSync(projectFile, JSON.stringify(project))

  const { policy } = resolvePolicy({ deployment: deployment.defaults, project, minimums: deployment.minimums })
  const browser = runAuditDetailed(parseCollection(collection), policy.audit).findings.map(
    (finding) => `${finding.ruleId}:${finding.severity}`
  )

  const run = spawnSync(
    process.execPath,
    [
      '--import',
      'tsx',
      'cli/postscope.ts',
      file,
      '--format',
      'json',
      '--fail-on',
      'none',
      '--config',
      projectFile,
      '--deployment-policy',
      deploymentFile,
    ],
    { encoding: 'utf8', cwd: process.cwd() }
  )
  assert.equal(run.status, 0, run.stderr)
  const report = JSON.parse(run.stdout) as { findings: { ruleId: string; severity: string }[] }
  const cliFindings = report.findings.map((finding) => `${finding.ruleId}:${finding.severity}`)
  assert.deepEqual(cliFindings.sort(), browser.sort())
  assert.ok(browser.length > 0)
  assert.ok(!browser.some((finding) => finding.startsWith(`${first}:`) || finding.startsWith(`${third}:`)))
  assert.match(run.stderr, new RegExp(`Policy: ${second} stays at critical`))

  const invalid = path.join(tmp, 'invalid.json')
  fs.writeFileSync(invalid, JSON.stringify({ minimums: { disabledRules: ['NOPE'] } }))
  const failed = spawnSync(process.execPath, ['--import', 'tsx', 'cli/postscope.ts', file, '--deployment-policy', invalid], {
    encoding: 'utf8',
    cwd: process.cwd(),
  })
  assert.notEqual(failed.status, 0)
  assert.match(failed.stderr, /invalid deployment policy/)
})

test('governed mode: browser storage cannot change the governed result or satisfy a gate', async () => {
  const { resolveAuditPolicy } = await import('../src/lib/auditPreferences')
  const { buildProvenance, gateRefusal } = await import('../src/lib/provenance')
  const critical = RULE_LIST.filter((rule) => rule.severity === 'critical').map((rule) => rule.id)
  const server = { disabledRules: [first], severityOverrides: {} }

  // Without minimums nothing is governed.
  assert.equal(resolveAuditPolicy(server, null, false).mode, 'open')
  assert.equal(resolveAuditPolicy(server, { disabledRules: [third] }, false).mode, 'open')

  // Governed, no stored preferences: the governed result.
  const plain = resolveAuditPolicy(server, null, true, critical)
  assert.equal(plain.mode, 'governed')

  // Someone switches a critical rule off in browser storage: it stays on, and the result is still the governed one.
  const tampered = resolveAuditPolicy(server, { disabledRules: [critical[0]] }, true, critical)
  assert.deepEqual(tampered.audit, plain.audit)
  assert.equal(tampered.mode, 'governed')
  assert.match(tampered.overruled.join(' '), new RegExp(`${critical[0]} stays on`))
  assert.deepEqual(tampered.governedAudit, plain.audit)

  // A change that is allowed (a non critical rule off) is a preview, and the governed result is untouched.
  const experiment = resolveAuditPolicy(server, { disabledRules: [first, third] }, true, critical)
  assert.equal(experiment.mode, 'preview')
  assert.deepEqual(experiment.governedAudit, plain.audit)
  assert.ok(experiment.audit.disabledRules?.includes(third))

  const parsed = parseCollection(kitchenSinkCollection())
  const provenance = (mode: 'open' | 'governed' | 'preview', origin: 'browser' | 'cli' | 'ci') =>
    buildProvenance({
      parsed,
      audit: plain.audit,
      weights: resolvePolicy({}).policy.weights,
      packs: ['core'],
      sourceText: '{}',
      policyMode: mode,
      origin,
    })
  assert.equal(gateRefusal(provenance('governed', 'ci')), null)
  assert.match(gateRefusal(provenance('governed', 'browser')) ?? '', /browser/)
  assert.match(gateRefusal(provenance('governed', 'cli')) ?? '', /not a trusted run/)
  assert.match(gateRefusal(provenance('preview', 'ci')) ?? '', /preview/)
  assert.match(gateRefusal(provenance('open', 'ci')) ?? '', /nothing is governed/)
  assert.match(gateRefusal(undefined) ?? '', /no provenance/)
})

test('the CLI refuses a result that is not governed and trusted when --require-governed is set', () => {
  const file = path.join(tmp, 'gate.postman_collection.json')
  fs.writeFileSync(file, JSON.stringify(kitchenSinkCollection()))
  const deployment = path.join(tmp, 'gate-deployment.json')
  fs.writeFileSync(deployment, JSON.stringify({ minimums: { severityOverrides: { [second]: 'critical' }, requiredRules: [first] } }))
  const run = (args: string[], ci: boolean) =>
    spawnSync(process.execPath, ['--import', 'tsx', 'cli/postscope.ts', file, '--fail-on', 'none', '--no-config', ...args], {
      encoding: 'utf8',
      cwd: process.cwd(),
      env: { ...process.env, CI: ci ? 'true' : '' },
    })
  assert.equal(run(['--require-governed'], true).status, 1, 'no deployment minimums')
  assert.match(run(['--require-governed'], true).stderr, /nothing is governed/)
  assert.equal(run(['--deployment-policy', deployment, '--require-governed'], false).status, 1)
  assert.match(run(['--deployment-policy', deployment, '--require-governed'], false).stderr, /not a trusted run/)
  const governed = run(['--deployment-policy', deployment, '--require-governed'], true)
  assert.equal(governed.status, 0, governed.stderr)
  const flagged = run(['--deployment-policy', deployment, '--require-governed', '--disable', third], true)
  assert.equal(flagged.status, 1)
  assert.match(flagged.stderr, /local settings changed the result/)
  // Trying to switch off a required rule does not change a governed result.
  const required = run(['--deployment-policy', deployment, '--require-governed', '--disable', first], true)
  assert.equal(required.status, 0, required.stderr)
  assert.match(required.stderr, new RegExp(`${first} stays on`))
})

test('requiredRules is accepted only in minimums and only for known rules', () => {
  assert.deepEqual(parseDeploymentPolicy({ minimums: { requiredRules: [first] } }).errors, [])
  assert.match(parseDeploymentPolicy({ defaults: { requiredRules: [first] } }).errors.join(' '), /belongs in "minimums"/)
  assert.match(parseDeploymentPolicy({ minimums: { requiredRules: ['NOPE'] } }).errors.join(' '), /known rule ids/)
})
