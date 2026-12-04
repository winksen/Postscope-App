import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { planScope, type FileChange } from '../cli/changeScope'
import { cleanCollection, kitchenSinkCollection } from './fixtures'

// The CLI runs inside a temporary repository, so the loader is named by its full address.
const TSX = pathToFileURL(path.resolve('node_modules/tsx/dist/loader.mjs')).href
const ROOT = path.resolve('/repo').split(path.sep).join('/')
const file = (name: string) => `${ROOT}/${name}`
const change = (name: string, kind: FileChange['kind'] = 'modified'): FileChange => ({ file: file(name), kind })
const candidate = (name: string, configFile?: string, environments: string[] = []) => ({
  file: file(name),
  configFile: configFile ? file(configFile) : undefined,
  environments: environments.map(file),
})
const plan = (over: Partial<Parameters<typeof planScope>[0]>) =>
  planScope({ base: 'main', changes: [], candidates: [], shared: [], include: [], exclude: [], root: ROOT, ...over })

test('only changed collections are scanned, and the rest are skipped with a reason', () => {
  const result = plan({
    changes: [change('a/a.postman_collection.json')],
    candidates: [candidate('a/a.postman_collection.json'), candidate('b/b.postman_collection.json')],
  })
  assert.deepEqual(
    result.decisions.map((d) => [d.action, d.file]),
    [
      ['scan', file('a/a.postman_collection.json')],
      ['skip', file('b/b.postman_collection.json')],
    ]
  )
  assert.match(result.decisions[1].reason, /unchanged since main/)
  assert.equal(result.nothingToScan, false)
})

test('a changed project config rescans the collections it governs, and only those', () => {
  const result = plan({
    changes: [change('team-a/.postscope.json')],
    candidates: [
      candidate('team-a/x.postman_collection.json', 'team-a/.postscope.json'),
      candidate('team-b/y.postman_collection.json', 'team-b/.postscope.json'),
    ],
  })
  assert.deepEqual(
    result.decisions.map((d) => d.action),
    ['scan', 'skip']
  )
  assert.match(result.decisions[0].reason, /project config changed/)
})

test('a changed environment rescans the collections that use it', () => {
  const result = plan({
    changes: [change('a/dev.postman_environment.json')],
    candidates: [
      candidate('a/x.postman_collection.json', undefined, ['a/dev.postman_environment.json']),
      candidate('b/y.postman_collection.json'),
    ],
  })
  assert.deepEqual(
    result.decisions.map((d) => d.action),
    ['scan', 'skip']
  )
  assert.match(result.decisions[0].reason, /environment it uses changed/)
})

test('a changed shared input (policy, baseline, manifest) rescans every collection', () => {
  const result = plan({
    changes: [change('policy/deployment.json')],
    shared: [file('policy/deployment.json')],
    candidates: [candidate('a/x.postman_collection.json'), candidate('b/y.postman_collection.json')],
  })
  assert.deepEqual(
    result.decisions.map((d) => d.action),
    ['scan', 'scan']
  )
  assert.equal(result.sharedChange, 'policy/deployment.json')
  assert.match(result.decisions[0].reason, /shared input changed/)
})

test('deleted collections are reported and never scanned, and no match is explicit', () => {
  const result = plan({
    changes: [change('gone.postman_collection.json', 'deleted')],
    candidates: [candidate('a/x.postman_collection.json')],
  })
  assert.deepEqual(result.deleted, [file('gone.postman_collection.json')])
  assert.equal(result.nothingToScan, true)
  assert.ok(!result.decisions.some((d) => d.file.includes('gone')))
  assert.equal(plan({ candidates: [] }).nothingToScan, true)
})

test('include and exclude narrow the candidates and say what they left out', () => {
  const candidates = [candidate('api/a.postman_collection.json'), candidate('legacy/b.postman_collection.json')]
  const changes = [change('api/a.postman_collection.json'), change('legacy/b.postman_collection.json')]
  const result = plan({ changes, candidates, exclude: ['legacy/**'] })
  assert.deepEqual(
    result.decisions.map((d) => d.file),
    [file('api/a.postman_collection.json')]
  )
  assert.deepEqual(result.filtered, [file('legacy/b.postman_collection.json')])
  assert.deepEqual(plan({ changes, candidates, include: ['api/**'] }).decisions.length, 1)
  assert.equal(plan({ changes, candidates, include: ['nothing/**'] }).nothingToScan, true)
})

test('the plan does not depend on the order of its input', () => {
  const candidates = [
    candidate('b.postman_collection.json'),
    candidate('a.postman_collection.json'),
    candidate('c.postman_collection.json'),
  ]
  const changes = [change('c.postman_collection.json'), change('a.postman_collection.json')]
  const forward = plan({ changes, candidates })
  const backward = plan({ changes: [...changes].reverse(), candidates: [...candidates].reverse() })
  assert.deepEqual(forward, backward)
})

// An end to end run in a real temporary repository.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'postscope-scope-'))
after(() => fs.rmSync(tmp, { recursive: true, force: true }))
const git = (...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], {
    cwd: tmp,
    encoding: 'utf8',
  })
const write = (name: string, content: unknown) => {
  fs.mkdirSync(path.dirname(path.join(tmp, name)), { recursive: true })
  fs.writeFileSync(path.join(tmp, name), JSON.stringify(content))
}
const cli = (...args: string[]) => {
  const result = spawnSync(process.execPath, ['--import', TSX, path.resolve('cli/postscope.ts'), ...args], { encoding: 'utf8', cwd: tmp })
  return { code: result.status, stdout: result.stdout, stderr: result.stderr }
}

test('end to end: unchanged is skipped, a change is scanned, a deletion is reported, a policy change rescans', () => {
  git('init', '-q', '-b', 'main')
  write('api/a.postman_collection.json', cleanCollection())
  write('api/b.postman_collection.json', cleanCollection())
  write('.postscope.json', { disabledRules: [] })
  git('add', '-A')
  git('commit', '-q', '-m', 'base')

  const none = cli('.', '--changed-since', 'HEAD')
  assert.equal(none.code, 0)
  assert.match(none.stderr, /No collection needs scanning/)
  assert.match(none.stderr, /PASS \(nothing to scan\)/)

  write('api/a.postman_collection.json', kitchenSinkCollection())
  const changed = cli('.', '--changed-since', 'HEAD', '--scope-report', 'scope.json', '--format', 'json')
  assert.equal(changed.code, 1, changed.stderr)
  assert.match(changed.stderr, /scan .*a\.postman_collection\.json: the collection was modified/)
  assert.match(changed.stderr, /skip .*b\.postman_collection\.json: unchanged since HEAD/)
  const scope = JSON.parse(fs.readFileSync(path.join(tmp, 'scope.json'), 'utf8'))
  assert.equal(scope.scanned.length, 1)
  assert.equal(scope.skipped.length, 1)
  assert.match(scope.scanned[0].sha256, /^[0-9a-f]{64}$/)
  assert.equal(scope.scanned[0].file, 'api/a.postman_collection.json')

  git('add', '-A')
  git('commit', '-q', '-m', 'change')
  fs.rmSync(path.join(tmp, 'api/b.postman_collection.json'))
  const deleted = cli('.', '--changed-since', 'HEAD', '--fail-on', 'none')
  assert.equal(deleted.code, 0)
  assert.match(deleted.stderr, /deleted .*b\.postman_collection\.json/)

  git('add', '-A')
  git('commit', '-q', '-m', 'delete')
  fs.writeFileSync(path.join(tmp, '.postscope.json'), JSON.stringify({ disabledRules: ['GET_WITH_BODY'] }))
  const config = cli('.', '--changed-since', 'HEAD', '--fail-on', 'none')
  assert.match(config.stderr, /scan .*a\.postman_collection\.json: its project config changed/)
})

test('a bad revision, a missing repository and stray options are usage errors', () => {
  assert.equal(cli('.', '--changed-since', 'no-such-rev').code, 2)
  assert.equal(cli('.', '--changed-since', '--output=x').code, 2)
  assert.equal(cli('.', '--include', 'x/**').code, 2, '--include needs --changed-since')
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'postscope-nogit-'))
  try {
    fs.writeFileSync(path.join(outside, 'a.postman_collection.json'), JSON.stringify(cleanCollection()))
    const result = spawnSync(process.execPath, ['--import', TSX, path.resolve('cli/postscope.ts'), '.', '--changed-since', 'HEAD'], {
      encoding: 'utf8',
      cwd: outside,
    })
    assert.equal(result.status, 2)
    assert.match(result.stderr, /not a Git repository|does not exist/)
  } finally {
    fs.rmSync(outside, { recursive: true, force: true })
  }
})
