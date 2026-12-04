import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { cleanCollection, kitchenSinkCollection } from './fixtures'

// The CLI runs inside temporary folders, so the loader is named by its full address.
const TSX = pathToFileURL(path.resolve('node_modules/tsx/dist/loader.mjs')).href
const read = (name: string) => fs.readFileSync(path.join('examples/ci', name), 'utf8')
const TEMPLATES = ['gitlab-ci.yml', 'azure-pipelines.yml', 'github-scan.yml', 'github-pr-scan.yml', 'plain.sh']

test('every template pins a PostScope release tag and never follows a moving reference', () => {
  const current = JSON.parse(fs.readFileSync('package.json', 'utf8')).version as string
  const order = (version: string) => version.split('.').reduce((total, part) => total * 1000 + Number(part), 0)
  for (const name of TEMPLATES) {
    const text = read(name)
    for (const ref of text.matchAll(/(?:Postscope-App@|POSTSCOPE_REF: |postscopeRef: |ref: )(v[\w.]+)/g)) {
      assert.match(ref[1], /^v\d+\.\d+\.\d+$/, `${name} pins a release tag`)
      assert.ok(order(ref[1].slice(1)) <= order(current) + 1, `${name} does not name a release that does not exist yet`)
    }
    assert.ok(!/@(main|master|latest)\b/.test(text), `${name} does not follow a branch`)
  }
})

test('every template keeps its reports after a policy failure', () => {
  assert.match(read('gitlab-ci.yml'), / {2}artifacts:\n {4}when: always/)
  const azure = read('azure-pipelines.yml')
  for (const task of ['PublishTestResults@2', 'PublishPipelineArtifact@1'])
    assert.match(azure, new RegExp(`${task}\\n {4}condition: always\\(\\)`))
  const github = read('github-scan.yml')
  assert.match(github, /Keep the reports\n {8}if: always\(\)/)
  assert.match(github, /Upload to code scanning\n {8}if: always\(\)/)
  assert.match(read('plain.sh'), /code=\$\?\n.*\nexit "\$code"/, 'the exit code of the scan is the exit code of the script')
})

test('every template scans once, fails on critical, and keeps the exit code', () => {
  for (const name of ['gitlab-ci.yml', 'azure-pipelines.yml', 'plain.sh']) {
    const text = read(name)
    assert.equal((text.match(/cli\.js[}"]* scan/g) ?? []).length, 1, `${name} scans once`)
    assert.match(text, /--fail-on critical/)
    assert.ok(!/\|\| true|\|\| exit 0|continue-on-error: true|set \+e/.test(text), `${name} does not hide a failure`)
  }
})

// The same command every template runs, against the three situations that matter.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'postscope-ci-'))
after(() => fs.rmSync(tmp, { recursive: true, force: true }))
const cli = (cwd: string, ...args: string[]) => {
  const result = spawnSync(process.execPath, ['--import', TSX, path.resolve('cli/postscope.ts'), ...args], {
    encoding: 'utf8',
    cwd,
    env: { ...process.env, NODE_OPTIONS: '' },
  })
  return { code: result.status, stdout: result.stdout, stderr: result.stderr }
}
const TEMPLATE_ARGS = (dir: string) => [
  'scan',
  'collections',
  '--fail-on',
  'critical',
  '--report',
  `junit=${path.join(dir, 'postscope-junit.xml')}`,
  '--report',
  `html=${path.join(dir, 'postscope-report.html')}`,
  '--report',
  `sarif=${path.join(dir, 'postscope.sarif')}`,
]
const repo = (name: string, collection: unknown, config?: unknown) => {
  const dir = path.join(tmp, name)
  fs.mkdirSync(path.join(dir, 'collections'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'collections', 'api.postman_collection.json'), JSON.stringify(collection))
  if (config) fs.writeFileSync(path.join(dir, '.postscope.json'), JSON.stringify(config))
  return dir
}
const REPORTS = ['postscope-junit.xml', 'postscope-report.html', 'postscope.sarif']

// Git is not needed: the CLI is run in a folder that is not a repository (the --changed-since option is not used).
test('a clean collection passes and every report is written', () => {
  const dir = repo('clean', cleanCollection())
  const result = cli(dir, ...TEMPLATE_ARGS(dir))
  assert.equal(result.code, 0, result.stderr)
  for (const file of REPORTS) assert.ok(fs.existsSync(path.join(dir, file)), file)
})

test('a new critical finding fails the template command, and the reports are still written', () => {
  const dir = repo('critical', kitchenSinkCollection())
  const result = cli(dir, ...TEMPLATE_ARGS(dir))
  assert.equal(result.code, 1)
  for (const file of REPORTS) assert.ok(fs.statSync(path.join(dir, file)).size > 0, `${file} is kept after the failure`)
  assert.match(fs.readFileSync(path.join(dir, 'postscope-junit.xml'), 'utf8'), /<failure/)
})

test('an approved exception (a reviewed suppression with a reason and an expiry) passes the same command', () => {
  const failing = repo('exception-probe', kitchenSinkCollection())
  const json = path.join(tmp, 'probe.json')
  cli(failing, 'scan', 'collections', '--fail-on', 'none', '--report', `json=${json}`, '--quiet')
  const report = JSON.parse(fs.readFileSync(json, 'utf8'))
  const critical = report.findings.filter((finding: { severity: string }) => finding.severity === 'critical')
  assert.ok(critical.length > 0)
  const expires = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10)
  const suppressions = critical.map((finding: { ruleId: string }) => ({
    ruleId: finding.ruleId,
    reason: 'Accepted in the design review, tracked in the risk register.',
    expires,
  }))
  const dir = repo('exception', kitchenSinkCollection(), { suppressions })
  const result = cli(dir, ...TEMPLATE_ARGS(dir))
  assert.equal(result.code, 0, result.stderr)
  assert.match(
    fs.readFileSync(path.join(dir, 'postscope-junit.xml'), 'utf8'),
    /skipped/,
    'the accepted findings are shown as skipped, not hidden'
  )
  const expired = repo('exception-expired', kitchenSinkCollection(), {
    suppressions: suppressions.map((item: object) => ({ ...item, expires: '2020-01-01' })),
  })
  assert.equal(cli(expired, ...TEMPLATE_ARGS(expired)).code, 1, 'an expired exception no longer passes')
})
