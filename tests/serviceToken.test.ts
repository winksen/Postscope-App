import { test } from 'node:test'
import assert from 'node:assert/strict'
import { bearerServiceToken, parseServiceToken, tokenLabel, tokenState, validateTokenRequest } from '../src/lib/serviceToken'

const SECRET = 'A'.repeat(43)
const TOKEN = `psk_0123456789ab_${SECRET}`

test('a token is parsed only when it has the exact shape', () => {
  assert.deepEqual(parseServiceToken(TOKEN), { id: '0123456789ab', secret: SECRET })
  for (const bad of [
    '',
    'psk_0123456789ab_short',
    `psk_0123456789AB_${SECRET}`,
    `xsk_0123456789ab_${SECRET}`,
    `${TOKEN}x`,
    `psk_0123456789ab_${SECRET}\n`.replace('\n', 'z'),
  ])
    assert.equal(parseServiceToken(bad), null, bad)
  assert.deepEqual(bearerServiceToken(`Bearer ${TOKEN}`), { id: '0123456789ab', secret: SECRET })
  assert.equal(bearerServiceToken(`Basic ${TOKEN}`), null)
  assert.equal(bearerServiceToken(undefined), null)
})

test('the label never contains the secret', () => {
  assert.equal(tokenLabel('0123456789ab'), 'psk_0123456789ab_...')
  assert.ok(!tokenLabel('0123456789ab').includes(SECRET))
})

test('a token is always short lived, named and limited to known scopes', () => {
  assert.deepEqual(validateTokenRequest({ name: 'CI main' }), { name: 'CI main', scopes: ['ingest'], lifetimeDays: 30 })
  assert.deepEqual(validateTokenRequest({ name: 'CI main', lifetimeDays: 90 }), { name: 'CI main', scopes: ['ingest'], lifetimeDays: 90 })
  for (const bad of [
    {},
    { name: 'x' },
    { name: 'CI main', lifetimeDays: 0 },
    { name: 'CI main', lifetimeDays: 91 },
    { name: 'CI main', lifetimeDays: 1.5 },
    { name: 'CI main', scopes: ['admin'] },
    { name: 'CI main', scopes: [] },
    null,
  ])
    assert.ok('problem' in (validateTokenRequest(bad) as object), JSON.stringify(bad))
})

test('state follows revocation and expiry', () => {
  assert.equal(tokenState({ expiresAt: 2000 }, 1000), 'active')
  assert.equal(tokenState({ expiresAt: 1000 }, 1000), 'expired')
  assert.equal(tokenState({ expiresAt: 2000, revokedAt: 500 }, 1000), 'revoked')
})
