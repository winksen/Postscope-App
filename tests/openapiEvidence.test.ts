import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { checkSpecificationExamples } from '../src/lib/openapi/contract'
import { contractMarkdown, contractSarif, CONTRACT_TOOL, locateIssues } from '../src/lib/openapi/contractEvidence'
import { locatePointer } from '../src/lib/openapi/sourcePointer'
import { parseOpenApiText } from '../src/lib/openapi/parse'

const YAML = `openapi: 3.0.3
info:
  title: T
  version: '1'
paths:
  /pets:
    parameters:
      - name: trace
        in: header
        schema: {type: string}
    post:
      summary: Create "pet"
      requestBody:
        content:
          application/json:
            schema:
              type: object
              required: [name]
              properties:
                name:
                  type: string
            example:
              age: 3
            examples:
              bad:
                value:
                  name: 5
      responses:
        '201':
          description: ok
          content:
            application/json:
              schema:
                type: object
                required:
                  - id
              example:
                name: x
  /a/b:
    get:
      description: |
        multi line
        paths:
          fake: key
      responses: {}
`

const JSON_TEXT = JSON.stringify(
  {
    openapi: '3.0.3',
    paths: {
      '/pets': {
        post: {
          requestBody: { content: { 'application/json': { schema: { type: 'object', required: ['name'] }, example: { age: 3 } } } },
        },
      },
    },
  },
  null,
  2
)

test('YAML pointers resolve to the exact line and column', () => {
  const at = (pointer: string) => locatePointer(YAML, pointer, 'yaml')
  assert.deepEqual(at('/openapi'), { line: 1, column: 1 })
  assert.deepEqual(at('/paths/~1pets/post/requestBody/content/application~1json/example'), { line: 22, column: 13 })
  assert.deepEqual(at('/paths/~1pets/post/requestBody/content/application~1json/examples/bad/value'), { line: 26, column: 17 })
  assert.deepEqual(at('/paths/~1pets/post/responses/201/content/application~1json/example'), { line: 37, column: 15 })
  assert.deepEqual(at('/paths/~1pets/parameters/0'), { line: 8, column: 7 })
  assert.deepEqual(at('/paths/~1pets/parameters/0/name'), { line: 8, column: 9 })
  assert.deepEqual(
    at('/paths/~1pets/post/responses/201/content/application~1json/schema/required/0'),
    null,
    'a scalar inside a nested list is not indexed; no false position is made up'
  )
  assert.equal(at('/paths/~1pets/post/nope'), null)
})

test('text inside a block scalar is never read as structure', () => {
  assert.equal(locatePointer(YAML, '/paths/~1a~1b/get/description/paths', 'yaml'), null)
  assert.deepEqual(locatePointer(YAML, '/paths/~1a~1b/get/responses', 'yaml'), { line: 45, column: 7 })
})

test('JSON pointers resolve to the value position', () => {
  assert.deepEqual(locatePointer(JSON_TEXT, '/openapi', 'json'), { line: 2, column: 14 })
  const example = locatePointer(JSON_TEXT, '/paths/~1pets/post/requestBody/content/application~1json/example', 'json')
  assert.ok(example)
  assert.equal(
    JSON_TEXT.split('\n')[example.line - 1].trim().startsWith('"example"') || JSON_TEXT.split('\n')[example.line - 1].includes('{'),
    true
  )
  assert.equal(locatePointer(JSON_TEXT, '/paths/~1nothing', 'json'), null)
})

test('a reviewer can open the exact YAML or JSON location of every issue, with distinct tool and rule provenance', () => {
  for (const [text, format] of [
    [YAML, 'yaml'],
    [JSON_TEXT, 'json'],
  ] as const) {
    const parsed = parseOpenApiText(text)
    assert.ok(parsed.ok)
    const evidence = locateIssues(checkSpecificationExamples(parsed.ok ? parsed.document : {}), text, format, 'api/openapi.' + format)
    assert.ok(evidence.issues.length > 0)
    for (const issue of evidence.issues) {
      assert.ok(issue.location, `${issue.pointer} was located`)
      assert.match(issue.ruleId, /^postscope\.contract\./)
      assert.equal(issue.file, 'api/openapi.' + format)
    }
    const sarif = contractSarif(evidence) as {
      runs: Array<{
        tool: { driver: { name: string } }
        results: Array<{ ruleId: string; locations: Array<{ physicalLocation: { region?: { startLine: number } } }> }>
      }>
    }
    assert.equal(sarif.runs[0].tool.driver.name, CONTRACT_TOOL.name)
    assert.ok(!/spectral/i.test(sarif.runs[0].tool.driver.name))
    assert.ok(
      sarif.runs[0].results.every(
        (r) => r.ruleId.startsWith('postscope.contract.') && typeof r.locations[0].physicalLocation.region?.startLine === 'number'
      )
    )
    const markdown = contractMarkdown(evidence)
    assert.match(markdown, /api\/openapi\.(yaml|json):\d+:\d+/)
    assert.match(markdown, /use Spectral/)
  }
})

test('the YAML example issues point at the lines of the example values', () => {
  const parsed = parseOpenApiText(YAML)
  assert.ok(parsed.ok)
  const evidence = locateIssues(checkSpecificationExamples(parsed.ok ? parsed.document : {}), YAML, 'yaml', 'openapi.yaml')
  const lines = YAML.split('\n')
  for (const issue of evidence.issues) {
    const line = lines[(issue.location?.line ?? 1) - 1]
    assert.match(line, /example|value/, `${issue.pointer} -> ${line}`)
  }
})

test('the companion Spectral recipe exists and does not claim PostScope replaces it', () => {
  assert.ok(fs.existsSync('examples/spectral/.spectral.yaml'))
  const doc = fs.readFileSync('docs/OPENAPI_INPUT.md', 'utf8')
  assert.match(doc, /Spectral/)
  assert.match(doc, /does not reimplement/)
})
