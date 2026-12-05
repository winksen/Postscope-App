import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildEvent, serializeEvent } from '../src/lib/integrationEvents'
import { signWebhook } from '../server/webhooks'
// @ts-expect-error the example is plain JavaScript with no declarations
import { createSeen, describe, handle, slackBody, teamsBody, verify } from '../examples/receivers/chat-relay.mjs'

const SECRET = { keyId: 'k1', secret: ['relay', 'test', 'secret', 'material', '0123456789', 'abcdef'].join('-') }
const PROJECT = 'prj_0123456789abcdef'
const NOW = 1_800_000_000_000
const event = (type: 'finding.opened' | 'integration.test' = 'finding.opened', key = 'c1') => {
  const built = buildEvent(
    type === 'integration.test'
      ? {
          type,
          occurredAt: new Date(NOW),
          projectId: PROJECT,
          actor: { kind: 'user', id: 'u' },
          subject: { kind: 'integration', destinationId: 'chat' },
          sourceKey: key,
        }
      : {
          type,
          occurredAt: new Date(NOW),
          projectId: PROJECT,
          actor: { kind: 'system', id: 'postscope' },
          subject: { kind: 'finding', ruleId: 'secrets.hardcoded', severity: 'critical', occurrence: 'a'.repeat(64) },
          link: '/projects/prj_0123456789abcdef/findings',
          sourceKey: key,
        }
  )
  assert.ok(built.ok)
  return built.ok ? built.event : (undefined as never)
}
const delivery = (e = event(), at = NOW) => {
  const body = serializeEvent(e)
  return { body, headers: { 'x-postscope-signature': signWebhook(SECRET, body, Math.floor(at / 1000)) } }
}
const chat = () => {
  const calls: Array<{ url: string; body: unknown }> = []
  const fetchImpl = async (url: string, init: { body: string }) => (calls.push({ url, body: JSON.parse(init.body) }), new Response('ok'))
  return { calls, fetchImpl }
}
const base = {
  secrets: [SECRET],
  now: NOW,
  slackUrl: 'https://hooks.slack.example/T/B/x',
  teamsUrl: 'https://teams.example/workflow/x',
  baseUrl: 'https://postscope.example.com/',
}

test('the example verifies exactly as the server signs', () => {
  const { body, headers } = delivery()
  assert.equal(verify(headers['x-postscope-signature'], body, [SECRET], NOW / 1000).ok, true)
  assert.equal(verify(headers['x-postscope-signature'], `${body} `, [SECRET], NOW / 1000).ok, false)
  assert.equal(verify(headers['x-postscope-signature'], body, [SECRET], NOW / 1000 + 301).reason, 'stale')
})

test('a valid delivery is relayed to Slack and Teams in their formats, with a link and no values', async () => {
  const { calls, fetchImpl } = chat()
  const result = await handle({ ...delivery(), ...base, fetchImpl, seen: createSeen() })
  assert.deepEqual(result, { status: 200, reason: 'relayed' })
  assert.equal(calls.length, 2)
  const text = slackBody(describe(event(), 'https://postscope.example.com/')).text
  assert.deepEqual(calls[0].body, { text })
  assert.match(
    text,
    /A finding was opened \(secrets\.hardcoded, critical\) in prj_0123456789abcdef\. https:\/\/postscope\.example\.com\/projects\//
  )
  assert.deepEqual(calls[1].body, teamsBody(text))
  assert.equal(
    (calls[1].body as { attachments: Array<{ contentType: string }> }).attachments[0].contentType,
    'application/vnd.microsoft.card.adaptive'
  )
})

test('a wrong signature, a tampered body and a stale capture are refused and nothing is relayed', async () => {
  const { calls, fetchImpl } = chat()
  const good = delivery()
  const run = (over: object) => handle({ ...good, ...base, fetchImpl, seen: createSeen(), ...over })
  assert.equal(
    (await run({ headers: { 'x-postscope-signature': good.headers['x-postscope-signature'].replace(/v1=./, 'v1=0') } })).status,
    401
  )
  assert.equal((await run({ body: good.body.replace('critical', 'info') })).status, 401)
  assert.equal((await run({ headers: {} })).status, 401)
  assert.equal((await run({ now: NOW + 3_600_000 })).reason, 'stale')
  assert.equal((await run({ secrets: [{ keyId: 'zz', secret: SECRET.secret }] })).reason, 'unknown-key')
  assert.equal(calls.length, 0)
})

test('a replay or a retry of the same event is answered but relayed once', async () => {
  const { calls, fetchImpl } = chat()
  const seen = createSeen()
  const first = await handle({ ...delivery(), ...base, fetchImpl, seen })
  const again = await handle({ ...delivery(), ...base, fetchImpl, seen })
  assert.equal(first.reason, 'relayed')
  assert.deepEqual(again, { status: 200, reason: 'repeat' })
  assert.equal(calls.length, 2, 'two chat posts for one event (Slack and Teams), not four')
})

test('a failing chat tool is a 502 so PostScope retries, and a connection test is accepted without posting', async () => {
  const failing = async () => new Response('no', { status: 500 })
  assert.equal((await handle({ ...delivery(), ...base, fetchImpl: failing, seen: createSeen() })).status, 502)
  const { calls, fetchImpl } = chat()
  const test = await handle({ ...delivery(event('integration.test')), ...base, fetchImpl, seen: createSeen() })
  assert.deepEqual(test, { status: 200, reason: 'test received' })
  assert.equal(calls.length, 0)
})
