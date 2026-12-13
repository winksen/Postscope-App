import { test } from 'node:test'
import assert from 'node:assert/strict'
import { PAGE_SIZE, pageWindow } from '../src/lib/pageWindow'

test('a short list is shown whole and a long one a page at a time', () => {
  assert.deepEqual(pageWindow(3, PAGE_SIZE), { shown: 3, remaining: 0, next: 0 })
  assert.deepEqual(pageWindow(10_000, PAGE_SIZE), { shown: 50, remaining: 9950, next: 50 })
})

test('every item is reachable by repeated steps', () => {
  let shown = pageWindow(127, PAGE_SIZE).shown
  for (let step = pageWindow(127, shown); step.next; step = pageWindow(127, shown)) shown += step.next
  assert.equal(shown, 127)
})
