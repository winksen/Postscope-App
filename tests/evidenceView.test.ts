import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { FindingEvidence } from '../src/lib/auditor'
import type { ParsedRequest } from '../src/lib/parser'
import {
  EXPAND_STEP,
  FIRST_PAGE,
  RENDER_BUDGET,
  anchored,
  evidenceNotice,
  evidenceWindow,
  requestContext,
  shownToReach,
} from '../src/lib/evidenceView'

const many = (count: number): FindingEvidence[] =>
  Array.from({ length: count }, (_, index) => ({ requestId: `r${index}`, location: `header X-${index}`, preview: `value-${index}` }))

test('a finding with thousands of entries opens on a bounded first page', () => {
  const window = evidenceWindow(5000, 0)
  assert.equal(window.shown, FIRST_PAGE)
  assert.equal(window.nextStep, EXPAND_STEP)
  assert.equal(window.beyondBudget, 5000 - RENDER_BUDGET)
  assert.ok(evidenceWindow(3, 0).shown === 3 && evidenceWindow(0, 0).shown === 0)
})

test('expanding is stepwise and can never exceed the render budget', () => {
  let requested = 0
  let rounds = 0
  for (;;) {
    const window = evidenceWindow(5000, requested)
    assert.ok(window.shown <= RENDER_BUDGET)
    if (window.revealable === 0) break
    requested = window.shown + window.nextStep
    rounds += 1
    assert.ok(rounds < 50)
  }
  assert.equal(evidenceWindow(5000, requested).shown, RENDER_BUDGET)
  assert.equal(evidenceWindow(5000, 999999).shown, RENDER_BUDGET)
})

test('anchors are stable, opaque and unique, and do not carry the location', () => {
  const list = many(300)
  const first = anchored(list)
  assert.equal(new Set(first.map((item) => item.anchor)).size, 300)
  assert.deepEqual(
    anchored([...list].reverse())
      .map((item) => item.anchor)
      .reverse(),
    first.map((item) => item.anchor),
    'order does not change an anchor'
  )
  assert.equal(anchored(list.slice(100))[0].anchor, first[100].anchor, 'removing earlier entries does not change anchors')
  assert.ok(first.every((item) => /^ev-[0-9a-f]{8}$/.test(item.anchor) && !item.anchor.includes('header')))
  const twins = anchored([{ location: 'x' }, { location: 'x' }])
  assert.notEqual(twins[0].anchor, twins[1].anchor, 'identical entries still get distinct anchors')
})

test('a link to an entry reveals exactly the page that contains it, or says it is out of reach', () => {
  const entries = anchored(many(1000))
  assert.equal(shownToReach(entries, entries[3].anchor), FIRST_PAGE)
  assert.equal(shownToReach(entries, entries[40].anchor), 41)
  assert.equal(shownToReach(entries, entries[RENDER_BUDGET - 1].anchor), RENDER_BUDGET)
  assert.equal(shownToReach(entries, entries[RENDER_BUDGET].anchor), null)
  assert.equal(shownToReach(entries, 'ev-00000000'), null)
})

test('hidden and unrecorded content is stated explicitly', () => {
  const notice = evidenceNotice(100, 3412, evidenceWindow(100, 0))
  assert.match(notice, /Showing 12 of 100 recorded locations/)
  assert.match(notice, /affects 3412 requests, but evidence is recorded for at most 100/)
  assert.match(
    evidenceNotice(5000, 5000, evidenceWindow(5000, 0)),
    /4800 more cannot be shown here to keep the page responsive; export a report/
  )
  assert.equal(evidenceNotice(1, 1, evidenceWindow(1, 0)), 'Showing 1 of 1 recorded location.')
})

test('request context shows method and path but never a query string or fragment', () => {
  const request = { method: 'get', url: 'https://api.example.com/items?token=abc123&x=1#frag' } as ParsedRequest
  assert.equal(requestContext(request), 'GET https://api.example.com/items')
  assert.equal(requestContext(undefined), null)
  assert.ok((requestContext({ method: 'GET', url: `https://a.example.com/${'x'.repeat(300)}` } as ParsedRequest) ?? '').length <= 130)
})

test('computing the window for a very large finding is constant work', () => {
  const started = Date.now()
  for (let i = 0; i < 100_000; i += 1) evidenceWindow(1_000_000, i % 400)
  assert.ok(Date.now() - started < 500)
})
