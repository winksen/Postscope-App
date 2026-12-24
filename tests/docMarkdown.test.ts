import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import { parseDoc } from '../src/lib/docMarkdown'

test('headings, wrapped paragraphs, lists and fenced code are read', () => {
  const doc = parseDoc(['# Title', '', 'Intro', 'wraps.', '', '## One', '- a', '- b', '```bash', '# not a heading', '```'].join('\r\n'))
  assert.equal(doc.title, 'Title')
  assert.deepEqual(doc.intro, [{ type: 'paragraph', text: 'Intro wraps.' }])
  assert.deepEqual(doc.sections, [
    {
      title: 'One',
      blocks: [
        { type: 'list', ordered: false, items: ['a', 'b'] },
        { type: 'code', text: '# not a heading' },
      ],
    },
  ])
})

test('the documents shown on the landing page have a title and content', () => {
  for (const file of ['SECURITY.md', 'docs/INSTALL.md', 'docs/REPORTING_BUGS.md']) {
    const doc = parseDoc(fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8'))
    assert.ok(doc.title, file)
    assert.ok(doc.sections.length > 0, file)
  }
})
