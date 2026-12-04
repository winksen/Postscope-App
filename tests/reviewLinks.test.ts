import { test } from 'node:test'
import assert from 'node:assert/strict'
import { RECOVERY_STEPS, UNAVAILABLE_TITLE, buildReviewPath, parseReviewPath } from '../src/lib/reviewLinks'

const PROJECT = 'prj_0123456789abcdef'
const REVISION = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d'

test('a link carries opaque ids and at most a rule id', () => {
  assert.equal(buildReviewPath({ projectId: PROJECT, revisionId: REVISION }), `/review/${PROJECT}/${REVISION}`)
  assert.equal(
    buildReviewPath({ projectId: PROJECT, revisionId: REVISION.toUpperCase(), finding: 'HARDCODED_TOKEN' }),
    `/review/${PROJECT}/${REVISION}?finding=HARDCODED_TOKEN`
  )
  assert.deepEqual(parseReviewPath(`/review/${PROJECT}/${REVISION}`, '?finding=HARDCODED_TOKEN'), {
    projectId: PROJECT,
    revisionId: REVISION,
    finding: 'HARDCODED_TOKEN',
  })
})

test('names, evidence and unknown parameters cannot be put into a link', () => {
  assert.throws(() => buildReviewPath({ projectId: 'Billing project', revisionId: REVISION }))
  assert.throws(() => buildReviewPath({ projectId: PROJECT, revisionId: 'Users/List users' }))
  assert.throws(() => buildReviewPath({ projectId: PROJECT, revisionId: REVISION, finding: 'not a rule' }))
  assert.equal(parseReviewPath(`/review/${PROJECT}/${REVISION}`, '?request=Users%2FList'), null)
  assert.equal(parseReviewPath(`/review/${PROJECT}/${REVISION}`, '?finding=lowercase'), null)
  assert.equal(parseReviewPath(`/review/${PROJECT}/${REVISION}/extra`), null)
  assert.equal(parseReviewPath('/review/Billing/List%20users'), null)
  assert.equal(parseReviewPath('/analyze'), null)
})

test('the unavailable page has one message and concrete recovery steps', () => {
  assert.match(UNAVAILABLE_TITLE, /not available/)
  assert.ok(RECOVERY_STEPS.length >= 3)
  assert.ok(RECOVERY_STEPS.some((step) => /signed in/.test(step)))
  assert.ok(RECOVERY_STEPS.some((step) => /add you to the project/.test(step)))
})
