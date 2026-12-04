import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseCollection } from '../src/lib/parser'
import { runAudit } from '../src/lib/auditor'
import { parseProjectConfig } from '../src/lib/projectConfig'
import { parseIdentityContext, type IdentityContext } from '../src/lib/iam/context'
import { analysisLimits } from '../src/lib/analysisLimits'
import { buildCoverage } from '../src/lib/coverage'
import { FAKE } from './fixtures'

const NOW = new Date('2026-12-09T00:00:00Z')
const SCHEMA = 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json'
const auth = { type: 'bearer', bearer: [{ key: 'token', value: '{{scimToken}}' }] }
const post = (name: string, url: string, body: unknown, extra: Record<string, unknown> = {}) => ({
  name,
  request: {
    method: 'POST',
    url,
    description: 'd',
    header: [{ key: 'Content-Type', value: 'application/scim+json' }],
    body: { mode: 'raw', raw: JSON.stringify(body) },
    ...extra,
  },
})

/** A joiner only collection: it creates users and says nothing about leavers. */
const joinerCollection = (extra: unknown[] = []) => ({
  info: { name: 'Joiner flow', schema: SCHEMA },
  auth,
  variable: [{ key: 'scimHost', value: 'https://scim.corp.example.com' }],
  item: [post('Create user', '{{scimHost}}/scim/v2/Users', { userName: 'new.hire@example.com' }), ...extra],
})
const run = (collection: Record<string, unknown>, identityContext?: IdentityContext) =>
  runAudit(parseCollection(collection), {
    rulePacks: { enabled: ['iam-iga', 'iam-am'] },
    now: NOW,
    ...(identityContext ? { identityContext } : {}),
  })
const ids = (findings: Array<{ ruleId: string }>) => findings.map((finding) => finding.ruleId)

const declared: IdentityContext = {
  workflows: [{ handledElsewhere: ['disable'], where: 'Leaver collection', reason: 'Leavers run from a separate scheduled collection' }],
}

test('without context a joiner only collection is reported as having no leaver control', () => {
  assert.ok(ids(run(joinerCollection())).includes('JML_LEAVER_NOT_COVERED'))
})

test('a declared split lifecycle is not reported as a missing control and is listed as unverified', () => {
  const parsed = parseCollection(joinerCollection())
  const findings = runAudit(parsed, { rulePacks: { enabled: ['iam-iga'] }, now: NOW, identityContext: declared })
  assert.ok(!ids(findings).includes('JML_LEAVER_NOT_COVERED'))
  const limits = analysisLimits(parsed)
  assert.match(
    (limits.declaredContext ?? []).join('\n'),
    /JML_LEAVER_NOT_COVERED not raised: disable is declared as handled in Leaver collection/
  )
  const coverage = buildCoverage({ requests: 1, audit: {}, packs: ['core', 'iam-iga'], active: 0, suppressed: 0, limits })
  assert.match(coverage.gaps.join('\n'), /declared context: .*not verified from this export/)
  assert.equal(coverage.verdict, 'clean_with_gaps')
})

test('an expired declaration or one for a different control does not apply', () => {
  const expired: IdentityContext = { workflows: [{ ...declared.workflows![0], expires: '2026-01-01' }] }
  assert.ok(ids(run(joinerCollection(), expired)).includes('JML_LEAVER_NOT_COVERED'))
  const revokeOnly: IdentityContext = { workflows: [{ ...declared.workflows![0], handledElsewhere: ['revoke'] }] }
  assert.ok(ids(run(joinerCollection(), revokeOnly)).includes('JML_LEAVER_NOT_COVERED'))
})

test('overriding context never suppresses literal secret checks or other rules', () => {
  const withSecret = joinerCollection([
    {
      name: 'Leaky',
      request: {
        method: 'GET',
        url: 'http://scim.corp.example.com/scim/v2/Users',
        description: 'd',
        header: [{ key: 'X-API-Key', value: FAKE.apiKey }],
      },
    },
  ])
  const findings = ids(run(withSecret, declared))
  assert.ok(findings.includes('HARDCODED_API_KEY'))
  assert.ok(findings.includes('INSECURE_HTTP'))
  assert.ok(!findings.includes('JML_LEAVER_NOT_COVERED'))
})

test('a declared platform is added next to detected signals and labelled as declared', () => {
  const collection = {
    info: { name: 'Gateway', schema: SCHEMA },
    auth,
    item: [post('Token', 'https://idp.corp.example.com/oauth2/v1/token', { grant_type: 'client_credentials' })],
  }
  const parsed = parseCollection(collection)
  runAudit(parsed, {
    rulePacks: { enabled: ['iam-am'] },
    now: NOW,
    identityContext: { platforms: [{ host: 'idp.corp.example.com', platform: 'okta', reason: 'Our Okta tenant behind a custom domain' }] },
  })
  const okta = parsed.identity?.platforms.find((platform) => platform.id === 'okta')
  assert.ok(okta)
  assert.match(okta?.signals.join('\n') ?? '', /declared by policy for host idp\.corp\.example\.com/)
  assert.equal(parsed.identity?.endpoints.find((endpoint) => endpoint.class === 'oauth.token')?.platform, 'okta')
  const plain = parseCollection(collection)
  runAudit(plain, { rulePacks: { enabled: ['iam-am'] }, now: NOW })
  assert.equal(
    plain.identity?.platforms.find((platform) => platform.id === 'okta'),
    undefined,
    'without the declaration nothing is invented'
  )
})

test('invalid declarations fail validation', () => {
  const bad: Array<[unknown, RegExp]> = [
    [{ platforms: [{ host: '*', platform: 'okta', reason: 'Our Okta tenant here' }] }, /host glob/],
    [{ platforms: [{ host: 'idp.example.com', platform: 'nope', reason: 'Our Okta tenant here' }] }, /platform must be one of/],
    [{ platforms: [{ host: 'idp.example.com', platform: 'okta', reason: 'short' }] }, /reason is required/],
    [{ workflows: [{ handledElsewhere: [], where: 'Leaver collection', reason: 'Leavers run separately' }] }, /handledElsewhere/],
    [{ workflows: [{ handledElsewhere: ['disable'], reason: 'Leavers run separately' }] }, /where is required/],
    [{ workflows: [{ handledElsewhere: ['secrets'], where: 'X collection', reason: 'Leavers run separately' }] }, /handledElsewhere/],
    [
      { workflows: [{ handledElsewhere: ['disable'], where: 'X collection', reason: 'Leavers run separately', expires: 'soon' }] },
      /expires/,
    ],
    [{ other: [] }, /unknown key/],
    [{ workflows: Array.from({ length: 21 }, () => declared.workflows![0]) }, /more than 20/],
  ]
  for (const [input, message] of bad) assert.match(parseIdentityContext(input).errors.join('\n'), message, JSON.stringify(input))
  assert.deepEqual(parseIdentityContext(declared).errors, [])
  const config = parseProjectConfig({ policyVersion: 1, identityContext: declared })
  assert.deepEqual(config.errors, [])
  assert.equal(config.config.identityContext?.workflows?.length, 1)
  assert.ok(parseProjectConfig({ policyVersion: 1, identityContext: { workflows: [{ handledElsewhere: ['disable'] }] } }).errors.length > 0)
})
