import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

/**
 * Static checks for the accessibility of the review and repair journeys. They read the component sources, so they run
 * with the unit tests and catch the common regressions early; the browser checks in `e2e/a11y.spec.ts` cover behavior.
 */
const read = (file: string) => fs.readFileSync(path.join('src', file), 'utf8')
const tsx = (dir: string) =>
  fs
    .readdirSync(path.join('src', dir))
    .filter((name) => name.endsWith('.tsx'))
    .map((name) => `${dir}/${name}`)

test('every dialog has a title and a description for assistive technology', () => {
  for (const file of [...tsx('components'), ...tsx('pages')]) {
    const source = read(file)
    if (!source.includes('<DialogContent')) continue
    assert.ok(source.includes('<DialogTitle'), `${file} has a dialog without a title`)
    assert.ok(source.includes('<DialogDescription'), `${file} has a dialog without a description`)
  }
})

test('actions that discard work ask first, and the confirmation is an alert dialog that starts on Cancel', () => {
  const confirm = read('components/ConfirmDialog.tsx')
  assert.match(confirm, /role="alertdialog"/)
  assert.match(confirm, /onOpenAutoFocus/)
  assert.match(confirm, /cancel\.current\?\.focus\(\)/)
  const repair = read('pages/RepairPage.tsx')
  assert.match(repair, /<ConfirmDialog/)
  assert.match(repair, /onClick=\{\(\) => setConfirmReset\(true\)\}/, 'Reset repairs opens the confirmation instead of acting')
  assert.doesNotMatch(repair, /onClick=\{\(\) => void handleReset\(\)\}/)
  assert.match(read('components/CollectionLibraryModal.tsx'), /window\.confirm\(/, 'removing a saved collection is confirmed')
})

test('repair outcomes are announced to screen readers through a polite status region', () => {
  const repair = read('pages/RepairPage.tsx')
  assert.match(repair, /role="status" aria-live="polite" data-testid="repair-announcement"/)
  for (const message of ['Applied ', 'Repaired collection downloaded', 'All repairs were discarded', 'Last repair undone']) {
    assert.ok(repair.includes(message), `announces: ${message}`)
  }
})

test('every page of the analyzer, including Identity, has a top level heading', () => {
  for (const page of [
    'OverviewPage',
    'RequestsPage',
    'SecurityPage',
    'HygienePage',
    'RepairPage',
    'ScorePage',
    'ComparePage',
    'IdentityPage',
  ]) {
    assert.match(read(`pages/${page}.tsx`), /<h1[\s>]/, `${page} has an h1`)
  }
})

test('icon only buttons are named', () => {
  for (const file of [...tsx('components'), ...tsx('pages')]) {
    const source = read(file)
    for (const match of source.matchAll(/<Button\b([^>]*)>\s*<([A-Z][A-Za-z]+)\b[^>]*\/>\s*<\/Button>/g)) {
      assert.match(match[1], /aria-label=/, `${file}: an icon only button (${match[2]}) has no aria-label`)
    }
  }
})

test('the e2e suite checks the identity page and the triage and repair dialogs', () => {
  const spec = fs.readFileSync(path.join('e2e', 'a11y.spec.ts'), 'utf8')
  assert.match(spec, /identity page/i)
  assert.match(spec, /Discard all repairs/)
  assert.match(spec, /toBeFocused/)
})
