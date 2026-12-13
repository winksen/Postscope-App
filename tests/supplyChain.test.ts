import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { build } from 'esbuild'
import { blockingAdvisories } from '../scripts/auditCheck.mjs'

const fixture = {
  vulnerabilities: {
    bad: { via: [{ severity: 'critical', title: 'Remote code execution', url: 'https://github.com/advisories/GHSA-test-0000-0001' }] },
    mild: { via: [{ severity: 'moderate', title: 'Minor', url: 'https://github.com/advisories/GHSA-test-0000-0002' }, 'bad'] },
  },
}
const exception = { id: 'GHSA-test-0000-0001', owner: 'maintainer', reason: 'not reachable', expires: '2027-01-31' }

test('a severe advisory blocks, and only an owned exception that has not expired lifts it', () => {
  assert.equal(blockingAdvisories(fixture, [], '2026-12-13').length, 1)
  assert.equal(blockingAdvisories(fixture, [exception], '2026-12-13').length, 0)
  assert.equal(blockingAdvisories(fixture, [exception], '2027-02-01').length, 1)
  assert.throws(() => blockingAdvisories(fixture, [{ id: exception.id }], '2026-12-13'), /owner, reason and expires/)
})

test('every workflow action is pinned to a full commit', () => {
  const workflows = readdirSync('.github/workflows').map((name) => `.github/workflows/${name}`)
  for (const file of [...workflows, 'action.yml']) {
    for (const [, uses] of readFileSync(file, 'utf8').matchAll(/^\s*(?:- )?uses:\s*(\S+)/gm))
      if (!uses.startsWith('./')) assert.match(uses, /@[0-9a-f]{40}$/, `${file}: ${uses}`)
  }
})

test('the code bundled into the image comes only from runtime dependencies', async () => {
  const lock = JSON.parse(readFileSync('package-lock.json', 'utf8')) as { packages: Record<string, { dev?: boolean }> }
  const result = await build({
    entryPoints: ['server/index.ts', 'server/libraryCli.ts', 'cli/postscope.ts'],
    bundle: true,
    platform: 'node',
    format: 'esm',
    outdir: 'unused',
    write: false,
    metafile: true,
    logLevel: 'silent',
  })
  const bundled = new Set(
    Object.keys(result.metafile.inputs).flatMap((input) => input.match(/^node_modules\/(@[^/]+\/[^/]+|[^/]+)/)?.[0] ?? [])
  )
  for (const location of bundled) assert.ok(!lock.packages[location]?.dev, `${location} is bundled but is a development dependency`)
  const runtime = readFileSync('Dockerfile', 'utf8').split('AS runtime')[1]
  assert.ok(!/^COPY .*node_modules/m.test(runtime), 'the image copies no modules')
})
