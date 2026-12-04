import { test } from 'node:test'
import assert from 'node:assert/strict'
import { findScriptSecrets, scrubScript } from '../src/lib/scriptSecrets'
import { MAX_SOURCE, readBindings } from '../src/lib/scriptConstants'
import { FAKE } from './fixtures'

const labels = (source: string) => findScriptSecrets(source).map((secret) => secret.label)

test('a literal secret behind an alias is found and the literal is what gets redacted', () => {
  const source = `const t = '${FAKE.refreshToken}'\nconst alias = t\npm.environment.set('accessToken', alias)`
  const found = findScriptSecrets(source)
  assert.ok(found.some((secret) => secret.label.includes('sets accessToken')))
  const scrubbed = scrubScript(source, 'REDACTED').text
  assert.ok(!scrubbed.includes(FAKE.refreshToken))
  assert.match(scrubbed, /pm\.environment\.set\('accessToken', alias\)/)
})

test('concatenation and templates are resolved when every part is known', () => {
  const half = FAKE.refreshToken.slice(0, 12)
  const rest = FAKE.refreshToken.slice(12)
  const concat = `const a = '${half}'\nconst b = '${rest}'\npm.environment.set('apiKey', a + b)`
  assert.ok(labels(concat).some((label) => label.includes('sets apiKey')))
  const tpl = `const p = 'Bearer'\nconst t = '${FAKE.bearer}'\npm.request.headers.add({ key: 'Authorization', value: \`\${p} \${t}\` })`
  assert.ok(labels(tpl).some((label) => label.includes('Authorization')))
  const computedKey = `const name = 'access' + 'Token'\npm.environment.set(name, '${FAKE.refreshToken}')`
  assert.ok(labels(computedKey).some((label) => label.includes('sets accessToken')))
})

test('dynamic values are never reported: unknown parts, calls, reassignment and shadowing', () => {
  const cases = [
    `const t = pm.environment.get('token')\npm.environment.set('accessToken', t)`,
    `const t = 'Bearer ' + pm.environment.get('token')\npm.request.headers.add({ key: 'Authorization', value: t })`,
    `const t = fetchToken()\npm.environment.set('accessToken', 'x' + t)`,
    `let t = '${FAKE.refreshToken}'\nt = pm.response.json().token\npm.environment.set('accessToken', t)`,
    `const t = '${FAKE.refreshToken}'\nconst t2 = 'other'\nvar t = 'z'\npm.environment.set('accessToken', t)`,
    `pm.environment.set('accessToken', unknownName + '${FAKE.refreshToken}')`,
    `const t = 'placeholder'\npm.environment.set('accessToken', t)`,
  ]
  for (const source of cases) assert.deepEqual(labels(source), [], source)
})

test('a plain literal is reported once, not twice', () => {
  const source = `pm.environment.set('accessToken', '${FAKE.refreshToken}')`
  assert.equal(findScriptSecrets(source).length, 1)
})

test('scripts are only read as text: hostile code never runs and budgets hold', () => {
  const sentinel = '__postscope_ran__'
  ;(globalThis as Record<string, unknown>)[sentinel] = false
  const hostile = `globalThis.${sentinel} = true\nwhile (true) {}\nprocess.exit(9)\nconst t = '${FAKE.refreshToken}'\npm.environment.set('accessToken', t)`
  const started = Date.now()
  assert.ok(labels(hostile).length > 0)
  assert.equal((globalThis as Record<string, unknown>)[sentinel], false)
  assert.ok(Date.now() - started < 1000)

  const huge = `const t = '${FAKE.refreshToken}'\n` + 'x'.repeat(MAX_SOURCE) + `\npm.environment.set('accessToken', t)`
  const bindings = readBindings(huge)
  assert.equal(bindings.truncated, true)
  assert.equal(bindings.map.size, 0)

  const many = Array.from({ length: 1000 }, (_, i) => `const v${i} = 'value-${i}'`).join('\n')
  const capped = readBindings(many)
  assert.equal(capped.truncated, true)
  assert.ok(capped.map.size <= 300)
})
