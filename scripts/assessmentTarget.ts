/**
 * A disposable, seeded server for an independent reviewer: two projects with one synthetic user per role in each, in a
 * temporary data folder, listening on this machine only. Identity comes from the trusted header, so anyone who can reach
 * the port can be any user: never expose it.
 *   npm run assessment:target
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { AddressInfo } from 'node:net'

export const ASSESSMENT_ROLES = ['viewer', 'contributor', 'reviewer', 'admin'] as const

export async function startAssessmentTarget(port = 0) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'postscope-assessment-'))
  Object.assign(process.env, {
    LOGGING_MODE: 'hybrid',
    DATA_DIR: path.join(dir, 'data'),
    TRUST_PROXY: 'true',
    TRUSTED_USER_HEADER: 'X-Auth-Request-Email',
    TRUSTED_PROXY_PEERS: '127.0.0.1, ::1',
    TEAM_ADMINS: 'owner@assessment.invalid',
  })
  const { createRequestHandler } = await import('../server/requestPipeline')
  const { createLimitedServer } = await import('../server/serverLimits')
  const { resetProjectStore, setMembership } = await import('../server/projectStore')
  const { actorId } = await import('../server/identity')

  const server = createLimitedServer(createRequestHandler({ mode: 'production', distDir: path.resolve('dist') }))
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

  const projects: { id: string; name: string; users: string[]; collectionId: string }[] = []
  for (const name of ['alpha', 'beta']) {
    const created = await fetch(`${base}/api/projects`, {
      method: 'POST',
      headers: { 'X-Auth-Request-Email': 'owner@assessment.invalid', 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    })
    const { id } = (await created.json()) as { id: string }
    const users: string[] = []
    for (const role of ASSESSMENT_ROLES) {
      const subject = `${role}.${name}@assessment.invalid`
      await setMembership(id, { type: 'user', actorId: actorId('proxy', subject), subject }, role, 'assessment')
      users.push(subject)
    }
    // Synthetic only: a marker value per project, so a cross-project leak is recognizable.
    const rawJson = JSON.stringify({
      info: { name: `${name} synthetic collection` },
      item: [
        {
          name: `${name} login`,
          request: {
            method: 'POST',
            url: `http://${name}.assessment.invalid/oauth/token`,
            header: [{ key: 'Authorization', value: `Bearer synthetic-${name}-canary-0123456789` }],
          },
        },
      ],
    })
    const saved = await fetch(`${base}/api/collections?project=${id}`, {
      method: 'POST',
      headers: { 'X-Auth-Request-Email': `contributor.${name}@assessment.invalid`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ rawJson, name: `${name} synthetic` }),
    })
    if (!saved.ok) throw new Error(`seeding ${name} failed: ${saved.status}`)
    const { id: collectionId } = (await saved.json()) as { id: string }
    projects.push({ id, name, users, collectionId })
  }

  return {
    base,
    dir,
    projects,
    async close() {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      resetProjectStore()
      fs.rmSync(dir, { recursive: true, force: true })
    },
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const target = await startAssessmentTarget(Number(process.env.PORT) || 3099)
  console.log(`Assessment target: ${target.base}  (data in ${target.dir}, removed on Ctrl+C)`)
  for (const project of target.projects)
    console.log(`project ${project.name}: ${project.id}\n  collection ${project.collectionId}\n  users ${project.users.join(', ')}`)
  console.log('organization administrator: owner@assessment.invalid')
  console.log(`example: curl -H "X-Auth-Request-Email: viewer.alpha@assessment.invalid" ${target.base}/api/me`)
  process.once('SIGINT', () => void target.close().then(() => process.exit(0)))
}
