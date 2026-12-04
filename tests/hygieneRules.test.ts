import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseCollection } from '../src/lib/parser'
import { runAudit } from '../src/lib/auditor'

const SCHEMA = 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json'
const auth = { type: 'bearer', bearer: [{ key: 'token', value: '{{t}}' }] }
const request = (name: string) => ({
  name,
  request: { method: 'GET', url: '{{baseUrl}}/items', description: 'Lists items for the account.' },
})
const folder = (name: string, item: unknown[]) => ({ name, item })
const ids = (item: unknown[], variable: unknown[] = []) =>
  runAudit(parseCollection({ info: { name: 'Hygiene', schema: SCHEMA }, auth, variable, item })).map((finding) => finding.ruleId as string)
const variables = ['baseUrl', 'tenant', 'version'].map((key) => ({ key, value: 'x' }))

test('NO_COLLECTION_VARIABLES fires for a collection that defines almost no variables and not for a parameterized one', () => {
  assert.ok(ids([request('List')]).includes('NO_COLLECTION_VARIABLES'))
  assert.ok(!ids([request('List')], variables).includes('NO_COLLECTION_VARIABLES'))
})

test('DUPLICATE_REQUEST_NAMES fires only for the same name in the same folder', () => {
  assert.ok(ids([request('List'), request('List')], variables).includes('DUPLICATE_REQUEST_NAMES'))
  assert.ok(!ids([folder('A', [request('List')]), folder('B', [request('List')])], variables).includes('DUPLICATE_REQUEST_NAMES'))
})

test('PLACEHOLDER_REQUEST_NAMES fires for copied or default names', () => {
  assert.ok(ids([request('New Request'), request('Copy of List')], variables).includes('PLACEHOLDER_REQUEST_NAMES'))
  assert.ok(!ids([request('List invoices')], variables).includes('PLACEHOLDER_REQUEST_NAMES'))
})

test('DEEP_FOLDER_NESTING fires at five folders deep and not at four', () => {
  const nest = (depth: number): unknown => (depth === 0 ? request('Leaf') : folder(`Level ${depth}`, [nest(depth - 1)]))
  assert.ok(ids([nest(5)], variables).includes('DEEP_FOLDER_NESTING'))
  assert.ok(!ids([nest(4)], variables).includes('DEEP_FOLDER_NESTING'))
})
