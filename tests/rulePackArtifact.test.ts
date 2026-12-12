import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openRulePack, parsePinnedPacks, RulePackError, sealRulePack } from '../src/lib/rulePackArtifact'

const draft = () => ({
  packVersion: 1,
  name: 'team-https',
  version: '1.0.0',
  minVersion: '0.5.34',
  rules: [
    {
      id: 'CUSTOM_HTTPS',
      title: 'HTTPS only',
      description: 'd',
      recommendation: 'r',
      severity: 'critical',
      action: 'report',
      check: { selector: 'request.url', op: 'matches', value: '^https://' },
    },
  ],
  examples: [
    { rule: 'CUSTOM_HTTPS', name: 'plain', expect: 'report', url: 'http://a.test' },
    { rule: 'CUSTOM_HTTPS', name: 'secure', expect: 'pass', url: 'https://a.test' },
  ],
})

test('a sealed pack opens with its pin and records the digest', () => {
  const pack = sealRulePack(draft(), '0.5.34')
  const loaded = openRulePack(JSON.stringify(pack), pack.digest, '0.5.34')
  assert.equal(loaded.digest, pack.digest)
  assert.equal(loaded.set.rules.length, 1)
})

test('a tampered, incompatible or failing pack is refused', () => {
  const pack = sealRulePack(draft(), '0.5.34')
  const tampered = JSON.stringify({ ...pack, rules: [{ ...(pack.rules[0] as object), severity: 'info' }] })
  assert.throws(() => openRulePack(tampered, pack.digest, '0.5.34'), /pinned digest/)
  assert.throws(() => openRulePack(JSON.stringify(pack), pack.digest, '0.5.33'), /needs PostScope 0\.5\.34/)
  const wrong = draft()
  wrong.examples[0].expect = 'pass'
  assert.throws(() => sealRulePack(wrong, '0.5.34'), RulePackError)
})

test('pins accept only relative local paths with a full digest', () => {
  const digest = `sha256:${'a'.repeat(64)}`
  assert.equal(parsePinnedPacks([{ path: 'packs/a.json', digest }]).errors.length, 0)
  for (const file of ['https://example.test/a.json', '/etc/a.json', '..\\a.json', 'C:\\a.json'])
    assert.equal(parsePinnedPacks([{ path: file, digest }]).errors.length, 1, file)
  assert.equal(parsePinnedPacks([{ path: 'a.json', digest: 'sha256:abc' }]).errors.length, 1)
})

test('the CLI runs a pinned pack, fails on its findings and stops on a tampered one', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ps-pack-'))
  const pack = sealRulePack({ ...draft(), minVersion: '0.1.0' }, '0.5.34')
  fs.writeFileSync(path.join(dir, 'pack.json'), JSON.stringify(pack))
  fs.writeFileSync(path.join(dir, '.postscope.json'), JSON.stringify({ pinnedRulePacks: [{ path: 'pack.json', digest: pack.digest }] }))
  const file = path.join(dir, 'c.postman_collection.json')
  fs.writeFileSync(file, JSON.stringify({ info: { name: 'c' }, item: [{ name: 'a', request: { method: 'GET', url: 'http://x.test' } }] }))
  const scan = () =>
    spawnSync(process.execPath, ['--import', 'tsx', 'cli/postscope.ts', file, '--format', 'json'], { encoding: 'utf8', timeout: 90_000 })
  const first = scan()
  assert.equal(first.status, 1, first.stderr)
  const report = JSON.parse(first.stdout)
  assert.equal(report.teamRules.findings[0].ruleId, 'CUSTOM_HTTPS')
  assert.equal(report.teamRules.packs[0].digest, pack.digest)
  fs.writeFileSync(path.join(dir, 'pack.json'), JSON.stringify({ ...pack, version: '9.9.9' }))
  const second = scan()
  assert.equal(second.status, 2)
  assert.match(second.stderr, /pinned digest/)
  fs.rmSync(dir, { recursive: true, force: true })
})
