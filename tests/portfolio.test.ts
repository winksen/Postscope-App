import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { startAssessmentTarget } from '../scripts/assessmentTarget'
import type { portfolio as buildPortfolio } from '../server/portfolio'

let target: Awaited<ReturnType<typeof startAssessmentTarget>>
before(async () => {
  target = await startAssessmentTarget()
})
after(() => target.close())

const portfolio = async (user: string) => {
  const response = await fetch(`${target.base}/api/portfolio`, { headers: { 'X-Auth-Request-Email': user } })
  assert.equal(response.status, 200)
  return {
    text: await response.clone().text(),
    body: (await response.json()) as Awaited<ReturnType<typeof buildPortfolio>>,
  }
}

test('a reviewer of one project sees only its numbers', async () => {
  const [alpha, beta] = target.projects
  const { body, text } = await portfolio('reviewer.alpha@assessment.invalid')
  assert.equal(body.totals.projects, 1)
  assert.equal(body.projects[0].id, alpha.id)
  assert.equal(body.totals.open, body.projects[0].open)
  assert.ok(!text.includes(beta.id) && !text.includes('beta'))
})

test('a member of both projects sees both, a stranger sees none, and no scan means uncovered', async () => {
  const owner = await portfolio('owner@assessment.invalid')
  assert.equal(owner.body.totals.projects, 2)
  assert.equal(owner.body.totals.projectsWithoutScans, 2)
  assert.equal((await portfolio('stranger@assessment.invalid')).body.totals.projects, 0)
})
