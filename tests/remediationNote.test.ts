import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseReference, sanitizeLabel, sanitizeNote } from '../src/lib/remediationNote'
import { FAKE } from './fixtures'

test('notes are plain text: markup and script links are refused', () => {
  for (const bad of [
    '<script>alert(1)</script>',
    'see <img src=x onerror=alert(1)>',
    'click javascript:alert(1)',
    'data: text/html',
    'x onload=bad()',
    'a‮b',
    '<!-- hidden -->',
  ])
    assert.throws(() => sanitizeNote(bad), /plain text|control/, bad)
  assert.throws(() => sanitizeNote('   '), /empty/)
  assert.throws(() => sanitizeNote('x'.repeat(1001)), /longer/)
  assert.throws(() => sanitizeNote('a\u0001b'), /control/)
  assert.equal(sanitizeNote('Rotate the key, then 2 < 3 and a > b is fine.').redacted, 0)
})

test('credential-shaped text is replaced before it is stored', () => {
  const clean = sanitizeNote(`Rotated ${FAKE.githubToken} after the leak`)
  assert.equal(clean.redacted, 1)
  assert.ok(!clean.text.includes(FAKE.githubToken))
  assert.match(clean.text, /\[redacted\]/)
})

test('references are https links without credentials, query or fragment', () => {
  assert.deepEqual(parseReference('https://tracker.example.com/issues/42?token=abc#frag'), {
    url: 'https://tracker.example.com/issues/42',
    stripped: true,
  })
  assert.deepEqual(parseReference(' https://tracker.example.com/issues/42 '), {
    url: 'https://tracker.example.com/issues/42',
    stripped: false,
  })
  for (const bad of [
    'http://tracker.example.com/1',
    'javascript:alert(1)',
    'https://user:pw@tracker.example.com/1',
    'https://127.0.0.1/x',
    'https://localhost/x',
    'ftp://x.example.com',
    'not a url',
    '',
  ])
    assert.throws(() => parseReference(bad), /./, bad)
  assert.equal(sanitizeLabel(undefined), undefined)
  assert.throws(() => sanitizeLabel('<b>x</b>'), /plain text/)
})
