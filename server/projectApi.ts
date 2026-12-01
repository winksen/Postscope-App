import { timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { HttpError, readJsonBody, sendJson } from './http'
import { requestActor } from './identity'
import { teamIdentityActive } from './oidc'
import { isSameOriginRequest } from './security'
import { getBootstrapToken } from './runtimeConfig'
import { authorize, can } from './permissions'
import {
  ProjectError,
  bootstrapStatus,
  claimBootstrap,
  createProject,
  isOrgAdmin,
  membersOf,
  projectsFor,
  roleIn,
  visibleProject,
} from './projectStore'

function tokenMatches(req: IncomingMessage, expected: string): boolean {
  const sent = req.headers['x-bootstrap-token']
  if (typeof sent !== 'string' || sent.length !== expected.length) return false
  return timingSafeEqual(Buffer.from(sent), Buffer.from(expected))
}

/** `/api/bootstrap` and `/api/projects`. Every answer needs a resolved actor; a non member learns nothing about a project. */
export async function handleProjectApi(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
  const isBootstrap = url.pathname === '/api/bootstrap'
  const match = url.pathname.match(/^\/api\/projects(?:\/([^/]+))?$/)
  if (!isBootstrap && !match) return false
  if (!teamIdentityActive()) {
    sendJson(res, 404, { error: 'Not found' })
    return true
  }
  const actor = requestActor(req)
  if (!actor) {
    sendJson(res, 401, { error: 'Authentication required.' })
    return true
  }
  try {
    const changes = req.method === 'POST'
    if (changes && !isSameOriginRequest(req)) {
      sendJson(res, 403, { error: 'Cross-site request blocked.' })
      return true
    }

    if (isBootstrap) {
      if (req.method === 'GET' || req.method === 'HEAD') {
        const status = await bootstrapStatus()
        sendJson(res, 200, {
          available: !status.claimed && !status.configuredAdmins && getBootstrapToken() !== null,
          isAdmin: await isOrgAdmin(actor),
        })
        return true
      }
      if (req.method !== 'POST') {
        sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'GET, HEAD, POST' })
        return true
      }
      const token = getBootstrapToken()
      if (!token) {
        sendJson(res, 404, { error: 'Not found' })
        return true
      }
      if (!tokenMatches(req, token)) {
        sendJson(res, 403, { error: 'The setup token is wrong.' })
        return true
      }
      await claimBootstrap(actor)
      sendJson(res, 201, { ok: true })
      return true
    }

    const projectId = match?.[1] ? decodeURIComponent(match[1]) : null
    if (!projectId) {
      if (req.method === 'GET' || req.method === 'HEAD') {
        const entries = await projectsFor(actor)
        sendJson(res, 200, {
          projects: entries.map(({ project, role }) => ({ id: project.id, name: project.name, role, createdAt: project.createdAt })),
        })
        return true
      }
      if (req.method === 'POST') {
        if (!(await isOrgAdmin(actor))) {
          sendJson(res, 403, { error: 'Only organization administrators can create projects.' })
          return true
        }
        const body = await readJsonBody<{ name?: unknown }>(req, 10_000)
        const project = await createProject(actor, body?.name)
        sendJson(res, 201, { id: project.id, name: project.name, role: 'admin', createdAt: project.createdAt })
        return true
      }
      sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'GET, HEAD, POST' })
      return true
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'GET, HEAD' })
      return true
    }
    const entry = await visibleProject(actor, projectId)
    if (!entry) {
      sendJson(res, 404, { error: 'Project not found' })
      return true
    }
    // Organization administrators see that the project exists; its details need a membership.
    if (entry.role) await authorize(actor, projectId, 'project.read')
    const role = await roleIn(actor, projectId)
    const members =
      can(role, 'membership.read') || (await isOrgAdmin(actor))
        ? (await membersOf(projectId)).map((m) => ({ actorId: m.actorId, subject: m.subject, role: m.role }))
        : undefined
    sendJson(res, 200, {
      id: entry.project.id,
      name: entry.project.name,
      role: entry.role,
      createdAt: entry.project.createdAt,
      ...(members ? { members } : {}),
    })
    return true
  } catch (error) {
    if (error instanceof ProjectError || error instanceof HttpError) {
      sendJson(res, error.status, { error: error.message }, error instanceof HttpError ? error.headers : {})
      return true
    }
    throw error
  }
}
