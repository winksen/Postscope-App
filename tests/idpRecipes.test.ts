import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

const recipes = fs.readFileSync('docs/IDP_RECIPES.md', 'utf8')
const { oidcSettingsProblems } = await import('../server/oidc')

test('the settings block in the recipes passes the same validation the server runs at startup', () => {
  const block = /```text\n([\s\S]*?)```/.exec(recipes)?.[1] ?? ''
  assert.ok(block.includes('OIDC_ISSUER'))
  const saved = { ...process.env }
  try {
    for (const line of block.trim().split('\n')) {
      const [key, ...rest] = line.split('=')
      process.env[key] = rest.join('=')
    }
    assert.deepEqual(oidcSettingsProblems(), [])
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
    Object.assign(process.env, saved)
  }
})

test('the recipes cover both providers, logout, deprovisioning and troubleshooting without secrets', () => {
  for (const word of [
    'Keycloak',
    'Microsoft Entra ID',
    '/auth/callback',
    'end-session',
    'OIDC_CLAIMS_MAX_AGE_MINUTES',
    'Troubleshooting',
    'S256',
    'Group Membership',
    'group overage',
  ])
    assert.ok(recipes.includes(word), word)
  assert.doesNotMatch(recipes, /[0-9a-f]{32}/i)
  assert.ok(!recipes.includes(String.fromCharCode(0x2014)))
})
