import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runAudit } from '../src/lib/auditor'
import { requestLabelById } from '../src/lib/findingDisplay'
import { affects, findingIndex, requestIndex } from '../src/lib/lookupIndex'
import { parseCollection } from '../src/lib/parser'
import { findingsForRequest } from '../src/lib/requestFindings'
import { kitchenSinkCollection } from './fixtures'

test('indexed lookups return exactly what a full scan returns', () => {
  const parsed = parseCollection(kitchenSinkCollection())
  const findings = runAudit(parsed)
  for (const request of parsed.requests) {
    assert.deepEqual(
      findingsForRequest(request, findings),
      findings.filter((finding) => finding.affected.includes(request.id))
    )
    assert.equal(
      requestIndex(parsed.requests).get(request.id),
      parsed.requests.find((other) => other.id === request.id)
    )
    for (const finding of findings) assert.equal(affects(finding, request.id), finding.affected.includes(request.id))
  }
  assert.equal(requestLabelById('missing', parsed.requests), 'missing')
})

test('an index is built once per list and a new list gets its own', () => {
  const findings = runAudit(parseCollection(kitchenSinkCollection()))
  assert.equal(findingIndex(findings), findingIndex(findings))
  assert.notEqual(findingIndex(findings), findingIndex([...findings]))
})
