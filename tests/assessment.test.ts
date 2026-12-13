import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { startAssessmentTarget } from '../scripts/assessmentTarget'

test('the seeded target isolates its two projects and the guide states the real permission matrix', async () => {
  const target = await startAssessmentTarget()
  try {
    const [alpha, beta] = target.projects
    const read = (project: typeof alpha, user: string) =>
      fetch(`${target.base}/api/collections/${project.collectionId}?project=${project.id}`, {
        headers: { 'X-Auth-Request-Email': user },
      })
    assert.equal((await read(alpha, alpha.users[0])).status, 200)
    assert.equal((await read(alpha, beta.users[0])).status, 404)

    const { ACTIONS, can } = await import('../server/permissions')
    const guide = readFileSync('docs/SECURITY_ASSESSMENT.md', 'utf8')
    for (const action of ACTIONS) {
      const cells = (['viewer', 'contributor', 'reviewer', 'admin'] as const).map((role) => (can(role, action) ? 'yes' : 'no'))
      assert.ok(guide.includes(`| ${action} | ${cells.join(' | ')} |`), action)
    }
    assert.match(guide, /Independent review: not performed/)
  } finally {
    await target.close()
  }
})
