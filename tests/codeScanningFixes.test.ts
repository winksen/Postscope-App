import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseCollection } from '../src/lib/parser'
import { classifyEndpoint } from '../src/lib/iam/endpoints'

test('an auth type named like a built-in object property is counted as a number', () => {
  const request = (name: string) => ({
    name,
    request: { method: 'GET', url: 'https://api.example.com/a', auth: { type: 'constructor' } },
  })
  const parsed = parseCollection({ info: { name: 'x' }, item: [request('one'), request('two')] })
  assert.equal(parsed.authTypes.constructor as unknown, 2)
})

test('AWS IAM is recognised only when amazonaws.com ends the host', () => {
  const classify = (host: string) => classifyEndpoint({ method: 'POST', path: '/', host, params: new Map() })
  assert.equal(classify('iam.amazonaws.com'), 'cloud-iam.iam')
  assert.equal(classify('iam.us-gov.amazonaws.com:443'), 'cloud-iam.iam')
  assert.equal(classify('iam.cn-north-1.amazonaws.com.cn'), 'cloud-iam.iam')
  assert.notEqual(classify('iam.amazonaws.com.attacker.example'), 'cloud-iam.iam')
})
