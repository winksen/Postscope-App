import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { FETCH_EXIT_CODES } from '../cli/postmanFetch'

const read = (name: string) => fs.readFileSync(path.join('examples/ci', name), 'utf8')
const TEMPLATES = ['scheduled-fetch.yml', 'scheduled-fetch.gitlab-ci.yml', 'scheduled-fetch.sh']

test('the recipe is scheduled by the team CI, scopes the key to one job and never inlines it', () => {
  const github = read('scheduled-fetch.yml')
  assert.match(github, /schedule:\n\s+- cron:/)
  assert.match(github, /environment: postman/)
  assert.match(github, /POSTMAN_API_KEY: \$\{\{ secrets\.POSTMAN_API_KEY \}\}/)
  assert.ok(
    !/POSTMAN_API_KEY: \$\{\{ secrets\.POSTMAN_API_KEY \}\}[\s\S]*\n {4}env:/.test(github),
    'the key is a step variable, not a job-wide one'
  )
  assert.match(github, /permissions:\n\s+contents: read/)
  const gitlab = read('scheduled-fetch.gitlab-ci.yml')
  assert.match(gitlab, /\$CI_PIPELINE_SOURCE == "schedule"/)
  assert.match(gitlab, /masked, protected/)
  for (const name of TEMPLATES) {
    const text = read(name)
    assert.ok(!/--key\b|--api-key|--token|PMAK-/.test(text), `${name} never puts a key in a command or a file`)
    assert.ok(!/set -x|echo .*POSTMAN_API_KEY|printenv|env \|/.test(text), `${name} never prints the environment`)
  }
})

test('only the reports are published: the retrieved collection is not uploaded', () => {
  const github = read('scheduled-fetch.yml')
  const upload = github.slice(github.indexOf('Keep the reports'))
  assert.ok(!/postscope-source|collection\.postman/.test(upload), 'the source folder is not in the upload')
  assert.match(upload, /postscope\.sarif[\s\S]*postscope-junit\.xml[\s\S]*postscope-report\.html/)
  const gitlab = read('scheduled-fetch.gitlab-ci.yml')
  assert.ok(!/postscope-source|collection\.postman/.test(gitlab.slice(gitlab.indexOf('artifacts:'))))
  assert.match(read('scheduled-fetch.sh'), /The collection itself is not uploaded by default/)
})

test('a failure is never hidden', () => {
  for (const name of TEMPLATES)
    assert.ok(!/\|\| true|\|\| exit 0|continue-on-error: true|set \+e|allow_failure: true/.test(read(name)), name)
  const script = read('scheduled-fetch.sh')
  assert.match(script, /exit "\$code"/)
  for (const code of Object.values(FETCH_EXIT_CODES).filter((value) => value > 2))
    assert.match(script, new RegExp(`\\b${code}\\b`), `the script documents exit ${code}`)
})

// The script is run against a stand-in for the CLI so every outcome of the fetch can be produced without a network.
const sh = spawnSync('sh', ['-c', 'true'])
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'postscope-sched-'))
after(() => fs.rmSync(tmp, { recursive: true, force: true }))
const stub = path.join(tmp, 'stub.mjs')
fs.writeFileSync(
  stub,
  `import fs from 'node:fs'
const [command, sub] = process.argv.slice(2)
fs.appendFileSync(process.env.STUB_LOG, (command === 'scan' ? [command] : [command, sub]).join(' ') + '\\n')
const codes = { 'fetch postman': Number(process.env.STUB_FETCH ?? 0), 'fetch status': Number(process.env.STUB_STATUS ?? 0), scan: Number(process.env.STUB_SCAN ?? 0) }
const key = command === 'scan' ? 'scan' : command + ' ' + sub
if (key === 'fetch postman' && codes[key] === 0) fs.writeFileSync(process.argv[process.argv.indexOf('--output') + 1], '{}')
process.exit(codes[key])
`
)
function run(env: Record<string, string>) {
  const cwd = fs.mkdtempSync(path.join(tmp, 'run-'))
  const log = path.join(cwd, 'calls.log')
  const result = spawnSync('sh', [path.resolve('examples/ci/scheduled-fetch.sh')], {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      POSTSCOPE_CLI: stub.split(path.sep).join('/'),
      POSTSCOPE_COLLECTION_ID: 'abc',
      POSTSCOPE_FETCH_WAIT_SECONDS: '0',
      STUB_LOG: log,
      ...env,
    },
  })
  const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []
  return { code: result.status, out: result.stdout + result.stderr, calls }
}
const maybe = sh.status === 0 ? test : test.skip

maybe('a successful retrieval is checked for freshness and then scanned once', () => {
  const result = run({})
  assert.equal(result.code, 0)
  assert.deepEqual(result.calls, ['fetch postman', 'fetch status', 'scan'])
})

maybe('a policy failure keeps its exit code', () => {
  const result = run({ STUB_SCAN: '1' })
  assert.equal(result.code, 1)
  assert.deepEqual(result.calls.slice(-1), ['scan'])
})

maybe('a refused key, a missing collection and an unusable response end the run without a scan', () => {
  for (const code of [2, 10, 11, 14]) {
    const result = run({ STUB_FETCH: String(code) })
    assert.equal(result.code, code)
    assert.deepEqual(result.calls, ['fetch postman'], `exit ${code} does not retry and does not scan`)
    assert.match(result.out, /Nothing was scanned and nothing is published/)
  }
})

maybe('a rate limit or an unavailable source is retried, then fails the job instead of passing it', () => {
  for (const code of [12, 13]) {
    const result = run({ STUB_FETCH: String(code), POSTSCOPE_FETCH_ATTEMPTS: '3' })
    assert.equal(result.code, code)
    assert.deepEqual(result.calls, ['fetch postman', 'fetch postman', 'fetch postman'], `exit ${code} is tried three times`)
    assert.ok(!result.calls.includes('scan'), 'partial input is never scanned')
    assert.match(result.out, /stayed unavailable/)
  }
})

maybe('a file that is not a current copy of the source is not scanned', () => {
  const result = run({ STUB_STATUS: '1' })
  assert.notEqual(result.code, 0)
  assert.ok(!result.calls.includes('scan'))
  assert.match(result.out, /not a current copy/)
})

maybe('the collection id is required', () => {
  const result = spawnSync('sh', [path.resolve('examples/ci/scheduled-fetch.sh')], {
    cwd: tmp,
    encoding: 'utf8',
    env: { ...process.env, POSTSCOPE_COLLECTION_ID: '' },
  })
  assert.notEqual(result.status, 0)
})
