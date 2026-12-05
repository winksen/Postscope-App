import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildEvent, parseEvent } from '../src/lib/integrationEvents'
import { classifyAttempt } from '../src/lib/outboxPolicy'
import { isPrivateAddress } from '../src/lib/networkAddress'
import { occurrenceFingerprint } from '../src/lib/occurrences'
import { getWebhookPolicy, getWebhookSecrets } from '../server/runtimeConfig'
import {
  checkDestination,
  ReplayGuard,
  resolveDestination,
  sendWebhook,
  signWebhook,
  SIGNATURE_HEADER,
  SIGNATURE_TOLERANCE_SECONDS,
  verifyWebhook,
  type Lookup,
  type OutgoingRequest,
  type WebhookDestination,
} from '../server/webhooks'

const SECRET = { keyId: 'k1', secret: ['signing', 'material', 'for', 'tests', 'only', '0123456789'].join('-') }
const OLD_SECRET = { keyId: 'k0', secret: ['previous', 'signing', 'material', 'for', 'tests', '9876543210'].join('-') }
const PROJECT = 'prj_0123456789abcdef'
const destination: WebhookDestination = { id: 'hook-a', projectId: PROJECT, url: 'https://hooks.example.com/postscope' }
const policy = { allowedHosts: ['hooks.example.com', '*.partner.example'], internalHosts: [] as string[] }
const secrets = [{ ...SECRET, projectId: PROJECT, destinationId: 'hook-a' }]
const publicLookup: Lookup = async () => [{ address: '93.184.216.34', family: 4 }]

const claimed = () => {
  const built = buildEvent({
    type: 'finding.opened',
    occurredAt: new Date('2026-05-01T10:00:00.000Z'),
    projectId: PROJECT,
    actor: { kind: 'system', id: 'postscope' },
    subject: {
      kind: 'finding',
      ruleId: 'secrets.hardcoded',
      severity: 'critical',
      occurrence: occurrenceFingerprint('secrets.hardcoded', 'r', 'l'),
    },
    sourceKey: 'c1',
  })
  assert.ok(built.ok)
  const event = built.ok ? built.event : (undefined as never)
  return { payload: JSON.stringify(event), idempotencyKey: event.eventId, eventType: event.type, eventId: event.eventId }
}

test('signatures cover the timestamp and the exact body, and a receiver verifies them', () => {
  const body = '{"a":1}'
  const header = signWebhook(SECRET, body, 1_000)
  assert.match(header, /^t=1000,k=k1,v1=[0-9a-f]{64}$/)
  assert.deepEqual(verifyWebhook(header, body, [SECRET], 1_000), { ok: true, timestamp: 1_000 })
  assert.equal(signWebhook(SECRET, body, 1_000), header, 'repeatable')
  assert.notEqual(signWebhook(SECRET, body, 1_001), header)
  assert.notEqual(signWebhook(SECRET, `${body} `, 1_000), header)
})

test('receiver fixtures: wrong signature, tampered body, wrong key, malformed and missing headers all fail', () => {
  const body = '{"a":1}'
  const header = signWebhook(SECRET, body, 1_000)
  const reason = (h: string | undefined, b = body, keys = [SECRET]) => {
    const result = verifyWebhook(h, b, keys, 1_000)
    return result.ok ? 'ok' : result.reason
  }
  assert.equal(reason(header, '{"a":2}'), 'mismatch', 'body changed')
  assert.equal(reason(signWebhook({ ...SECRET, secret: 'x'.repeat(40) }, body, 1_000)), 'mismatch', 'signed with another secret')
  assert.equal(reason(header.replace(/v1=./, 'v1=0')), 'mismatch')
  assert.equal(reason(header.replace('t=1000', 't=1001')), 'mismatch', 'timestamp changed')
  assert.equal(reason(signWebhook({ ...SECRET, keyId: 'zz' }, body, 1_000)), 'unknown-key')
  assert.equal(reason(undefined), 'missing')
  assert.equal(reason(''), 'missing')
  for (const bad of ['garbage', 't=1000', 't=abc,k=k1,v1=' + '0'.repeat(64), `t=1000,k=k1,v1=short`, `t=1000.5,k=k1,v1=${'0'.repeat(64)}`])
    assert.equal(reason(bad), 'malformed', bad)
})

test('replay: an old capture is stale, a future one too, and an exact repeat inside the window is caught by the guard', () => {
  const body = '{"a":1}'
  const header = signWebhook(SECRET, body, 1_000)
  const at = (now: number) => {
    const result = verifyWebhook(header, body, [SECRET], now)
    return result.ok ? 'ok' : result.reason
  }
  assert.equal(at(1_000 + SIGNATURE_TOLERANCE_SECONDS), 'ok')
  assert.equal(at(1_000 + SIGNATURE_TOLERANCE_SECONDS + 1), 'stale')
  assert.equal(at(1_000 - SIGNATURE_TOLERANCE_SECONDS - 1), 'stale')
  const guard = new ReplayGuard()
  assert.equal(guard.accept('evt_1', 1_000), true)
  assert.equal(guard.accept('evt_1', 1_100), false, 'the same event again is a replay')
  assert.equal(guard.accept('evt_2', 1_100), true)
  assert.equal(
    guard.accept('evt_1', 1_000 + SIGNATURE_TOLERANCE_SECONDS * 2 + 1),
    true,
    'forgotten after the window, when the signature is stale anyway'
  )
})

test('key rotation: the first key signs and a receiver still holding the previous key list works for either', () => {
  const body = '{}'
  const header = signWebhook(SECRET, body, 5)
  assert.equal(verifyWebhook(header, body, [OLD_SECRET, SECRET], 5).ok, true)
  assert.equal(verifyWebhook(signWebhook(OLD_SECRET, body, 5), body, [OLD_SECRET, SECRET], 5).ok, true)
  assert.equal(verifyWebhook(header, body, [OLD_SECRET], 5).ok, false)
})

test('destinations: https only, allowlisted host names only, standard port, no credentials, no literal addresses', () => {
  const ok = (url: string) => checkDestination(url, policy).ok
  assert.equal(ok('https://hooks.example.com/x'), true)
  assert.equal(ok('https://a.partner.example/x'), true)
  assert.equal(ok('https://partner.example/x'), false, 'a wildcard needs a subdomain')
  assert.equal(ok('https://evilpartner.example/x'), false)
  assert.equal(ok('https://hooks.example.com.evil.test/x'), false)
  for (const url of [
    'http://hooks.example.com/x',
    'https://user:pw@hooks.example.com/x',
    'https://hooks.example.com:8443/x',
    'https://other.example.com/x',
    'https://127.0.0.1/x',
    'https://[::1]/x',
    'https://169.254.169.254/latest/meta-data',
    'https://10.0.0.1/x',
    'https://localhost/x',
    'ftp://hooks.example.com/x',
    'not a url',
  ])
    assert.equal(ok(url), false, url)
  assert.equal(
    checkDestination('https://hooks.example.com/x', { allowedHosts: [], internalHosts: [] }).ok,
    false,
    'no allowlist, no webhooks'
  )
})

test('address classification covers private, metadata, shared, multicast and every IPv6 spelling', () => {
  for (const host of [
    '10.0.0.1',
    '127.0.0.1',
    '169.254.169.254',
    '172.20.0.1',
    '192.168.5.5',
    '100.100.0.1',
    '198.18.0.1',
    '224.0.0.1',
    '255.255.255.255',
    '0.0.0.0',
    '::1',
    '0:0:0:0:0:0:0:1',
    '[::1]',
    'fe80::1',
    'fd12::1',
    '::ffff:10.0.0.1',
    'ff02::1',
    '2001:db8::1',
    'router.lan',
    'db.internal',
  ])
    assert.equal(isPrivateAddress(host), true, host)
  for (const host of ['93.184.216.34', '8.8.8.8', '2606:4700:4700::1111', 'hooks.example.com'])
    assert.equal(isPrivateAddress(host), false, host)
})

test('resolution: private, mixed and unresolvable answers are refused, and the internal policy allows only named hosts', async () => {
  const lookup =
    (...answers: string[]): Lookup =>
    async () =>
      answers.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }))
  assert.deepEqual(await resolveDestination('h', false, lookup('93.184.216.34')), { ok: true, address: '93.184.216.34', family: 4 })
  for (const answers of [
    ['10.0.0.5'],
    ['127.0.0.1'],
    ['169.254.169.254'],
    ['::1'],
    ['93.184.216.34', '10.0.0.5'],
    ['10.0.0.5', '93.184.216.34'],
  ]) {
    const result = await resolveDestination('h', false, lookup(...answers))
    assert.equal(result.ok, false, answers.join())
  }
  assert.equal(
    (await resolveDestination('h', true, lookup('10.0.0.5'))).ok,
    true,
    'an explicitly internal host may resolve to a private address'
  )
  assert.equal(
    (
      await resolveDestination('h', false, async () => {
        throw new Error('ENOTFOUND')
      })
    ).ok,
    false
  )
  assert.equal((await resolveDestination('h', false, async () => [])).ok, false)
})

test('a sent request goes to the checked address, carries the signature and idempotency key, and the name is resolved once', async () => {
  let lookups = 0
  const requests: OutgoingRequest[] = []
  const event = claimed()
  const result = await sendWebhook({
    destination,
    event,
    policy,
    secrets,
    now: () => 1_000_000,
    lookup: async () => ((lookups += 1), [{ address: '93.184.216.34', family: 4 }]),
    transport: async (request) => (requests.push(request), { status: 204 }),
  })
  assert.deepEqual(result, { status: 204 })
  assert.equal(lookups, 1)
  const [request] = requests
  assert.equal(request.address, '93.184.216.34')
  assert.equal(request.hostname, 'hooks.example.com')
  assert.equal(request.path, '/postscope')
  assert.equal(request.port, 443)
  assert.equal(request.body, event.payload)
  assert.equal(request.headers['Idempotency-Key'], event.idempotencyKey)
  assert.equal(request.headers['X-PostScope-Event'], 'finding.opened')
  assert.equal(verifyWebhook(request.headers[SIGNATURE_HEADER], request.body, [SECRET], 1_000).ok, true)
  assert.ok(parseEvent(request.body).ok, 'the body is a valid event and nothing else')
  assert.ok(!JSON.stringify(request.headers).includes(SECRET.secret), 'the secret is never sent')
})

test('rebinding: a name that resolves to a private address is refused before any request, and a later change of answer does not matter', async () => {
  let calls = 0
  const flip: Lookup = async () => (calls++ === 0 ? [{ address: '93.184.216.34', family: 4 }] : [{ address: '127.0.0.1', family: 4 }])
  const requests: OutgoingRequest[] = []
  const transport = async (request: OutgoingRequest) => (requests.push(request), { status: 200 })
  await sendWebhook({ destination, event: claimed(), policy, secrets, lookup: flip, transport })
  assert.equal(requests[0].address, '93.184.216.34', 'the connection uses the address that was checked')
  assert.equal(calls, 1, 'no second resolution that could return another answer')
  for (const address of ['127.0.0.1', '10.1.2.3', '169.254.169.254', '::1']) {
    requests.length = 0
    const result = await sendWebhook({
      destination,
      event: claimed(),
      policy,
      secrets,
      lookup: async () => [{ address, family: address.includes(':') ? 6 : 4 }],
      transport,
    })
    assert.match(result.refused ?? '', /private or loopback/, address)
    assert.equal(requests.length, 0, `${address}: nothing was sent`)
    assert.equal(classifyAttempt(result).kind, 'permanent')
  }
})

test('the internal-integration policy lets one named host reach a private address, and nothing else', async () => {
  const internal = { allowedHosts: [] as string[], internalHosts: ['hooks.corp.internal'] }
  const sent: OutgoingRequest[] = []
  const transport = async (request: OutgoingRequest) => (sent.push(request), { status: 200 })
  const lookup: Lookup = async () => [{ address: '10.0.0.7', family: 4 }]
  const ok = await sendWebhook({
    destination: { ...destination, url: 'https://hooks.corp.internal:8443/x' },
    event: claimed(),
    policy: internal,
    secrets,
    lookup,
    transport,
  })
  assert.deepEqual(ok, { status: 200 })
  assert.equal(sent[0].port, 8443)
  const other = await sendWebhook({
    destination: { ...destination, url: 'https://db.corp.internal/x' },
    event: claimed(),
    policy: internal,
    secrets,
    lookup,
    transport,
  })
  assert.ok(other.refused)
  assert.equal(sent.length, 1)
})

test('a destination without a secret for this project and destination is not sent', async () => {
  const requests: OutgoingRequest[] = []
  const transport = async (request: OutgoingRequest) => (requests.push(request), { status: 200 })
  for (const scoped of [[], [{ ...secrets[0], projectId: 'prj_ffffffffffffffff' }], [{ ...secrets[0], destinationId: 'hook-b' }]]) {
    const result = await sendWebhook({ destination, event: claimed(), policy, secrets: scoped, lookup: publicLookup, transport })
    assert.match(result.refused ?? '', /no signing secret/i)
  }
  assert.equal(requests.length, 0)
})

test('answers and failures map to what the outbox needs, and a redirect is never followed', async () => {
  const run = (transport: (r: OutgoingRequest) => Promise<{ status: number }>) =>
    sendWebhook({ destination, event: claimed(), policy, secrets, lookup: publicLookup, transport })
  assert.equal(classifyAttempt(await run(async () => ({ status: 302 }))).kind, 'permanent')
  assert.equal(classifyAttempt(await run(async () => ({ status: 500 }))).kind, 'transient')
  assert.equal(classifyAttempt(await run(async () => ({ status: 401 }))).kind, 'permanent')
  const down = await run(async () => {
    throw Object.assign(new Error('connect failed'), { code: 'ECONNREFUSED' })
  })
  assert.deepEqual(down, { error: 'ECONNREFUSED' })
  assert.equal(classifyAttempt(down).kind, 'transient')
  const unresolved = await sendWebhook({
    destination,
    event: claimed(),
    policy,
    secrets,
    lookup: async () => {
      throw new Error('ENOTFOUND')
    },
    transport: async () => ({ status: 200 }),
  })
  assert.equal(classifyAttempt(unresolved).kind, 'transient', 'a name that does not resolve yet is retried')
})

test('configuration: secrets are scoped and checked, and the policy lists only valid host names', () => {
  const saved = { ...process.env }
  try {
    process.env.WEBHOOK_SECRETS = [
      `${PROJECT}:hook-a:k1:${SECRET.secret}`,
      `${PROJECT}:hook-a:k0:${OLD_SECRET.secret}`,
      `${PROJECT}:hook-b:k1:short`,
      'bad',
      `prj_bad:hook-a:k1:${SECRET.secret}`,
    ].join(',')
    const keys = getWebhookSecrets()
    assert.deepEqual(
      keys.map((key) => [key.destinationId, key.keyId]),
      [
        ['hook-a', 'k1'],
        ['hook-a', 'k0'],
      ]
    )
    process.env.WEBHOOK_ALLOWED_HOSTS = 'Hooks.Example.com, *.partner.example, bad host, https://x.example'
    process.env.WEBHOOK_INTERNAL_HOSTS = 'hooks.corp.internal'
    assert.deepEqual(getWebhookPolicy(), {
      allowedHosts: ['hooks.example.com', '*.partner.example'],
      internalHosts: ['hooks.corp.internal'],
    })
    delete process.env.WEBHOOK_ALLOWED_HOSTS
    assert.deepEqual(getWebhookPolicy().allowedHosts, [])
  } finally {
    for (const name of ['WEBHOOK_SECRETS', 'WEBHOOK_ALLOWED_HOSTS', 'WEBHOOK_INTERNAL_HOSTS']) {
      if (saved[name] === undefined) delete process.env[name]
      else process.env[name] = saved[name]
    }
  }
})
