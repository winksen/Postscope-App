import { timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { HttpError, readJsonBody, sendJson } from './http'
import { actorId, requestActor, type Actor } from './identity'
import { recordAudit, recordAuditAttempt } from './auditLog'
import { oidcSessions } from './oidc'
import { getClientIp } from './security'
import { teamIdentityActive } from './oidc'
import { isSameOriginRequest } from './security'
import { getBootstrapToken } from './runtimeConfig'
import { authorize, can } from './permissions'
import { decisionEvidence } from './decisionEvidence'
import { revisionsOfCollection } from './revisions'
import { PROJECT_ID, REVISION_ID } from '../src/lib/reviewLinks'
import { createDraft, decideDraft, listDrafts, rollbackPolicy } from './policyDrafts'
import { approvedBaseline, decideProposal, listProposals, proposeBaseline } from './baselineStore'
import {
  exceptionNotices,
  sweepExpired,
  decideException,
  ExceptionInvalidError,
  listExceptions,
  requestException,
  withdrawException,
} from './exceptionStore'
import { bulkTriage } from './bulkTriage'
import { createView, deleteView, getView, listViews, runInbox, type SavedView } from './inboxStore'
import { inboxQueryFromParams, staleParts, type InboxQuery } from '../src/lib/inboxQuery'
import { etag, ifMatch } from './concurrency'
import {
  applyProjectOwnership,
  assignedTo,
  getOwnershipRules,
  listOccurrences,
  previewProjectOwnership,
  setOwnershipRules,
} from './occurrenceStore'
import { reviewGateFor } from './reviewStore'
import { listCiScans } from './ciScans'
import { projectTrends } from './trends'
import { portfolio, DEFAULT_STALE_DAYS } from './portfolio'
import { getBinding, setBinding, signingKeyIds } from './ingestTrust'
import { digestFor, evaluate, getPreferences, getWebhookTypes, setPreferences, setWebhookTypes } from './notifications'
import { listIssueLinks, previewIssues, publishIssues } from './githubIssues'
import { previewGitLabIssues, publishGitLabIssues } from './gitlabIssues'
import { listDestinations, removeDestination, replayDead, rotateKey, saveDestination, setPaused, testDestination } from './integrations'
import { createServiceToken, listServiceTokens, revokeServiceToken, rotateServiceToken } from './serviceTokens'
import { guidanceFor, latestRotationStates, listRotations, recordRotation } from './rotationStore'
import { buildTeamReport, teamReportMarkdown } from '../src/lib/teamReport'
import { isReportProfile } from '../src/lib/reportPrivacy'
import { cancelDeletion, deletionState, exportProject, onLegalHold, purgeProject, requestDeletion } from './projectLifecycle'
import { applyRetention, getRetentionPolicy, planRetention, setRetentionPolicy } from './retention'
import { parseOwnershipRules, type OwnershipRule } from '../src/lib/ownershipRules'
import { isOverdue, ownerState } from '../src/lib/findingOwner'
import { PolicyInvalidError, getProjectPolicy, projectPolicyHistory, setProjectPolicy } from './projectPolicy'
import {
  ConflictError,
  ProjectError,
  bootstrapStatus,
  membersToken,
  claimBootstrap,
  createProject,
  isOrgAdmin,
  membersOf,
  projectsFor,
  roleIn,
  visibleProject,
  removeMembership,
  setMembership,
  PROJECT_ROLES,
  type Principal,
  type ProjectRole,
} from './projectStore'

function tokenMatches(req: IncomingMessage, expected: string): boolean {
  const sent = req.headers['x-bootstrap-token']
  if (typeof sent !== 'string' || sent.length !== expected.length) return false
  return timingSafeEqual(Buffer.from(sent), Buffer.from(expected))
}

/** `/api/bootstrap` and `/api/projects`. Every answer needs a resolved actor; a non member learns nothing about a project. */
export async function handleProjectApi(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
  const isBootstrap = url.pathname === '/api/bootstrap'
  const match = url.pathname.match(
    /^\/api\/projects(?:\/([^/]+)(?:\/(members|policy(?:\/(?:drafts(?:\/decision)?|rollback))?|assigned|inbox|views|bulk|notifications|evidence|team-report|rotation|service-tokens|ci-scans|trends|ingest-trust|notification-(?:preferences|feed|digest|webhooks)|issues(?:\/(?:preview|publish))?|integrations(?:\/[a-z0-9-]+(?:\/(?:test|pause|resume|rotate|replay))?)?|review-link\/[^/]+|baseline(?:\/decision)?|exceptions(?:\/decision)?|ownership(?:\/(?:preview|apply))?|retention(?:\/(?:preview|apply))?|export|deletion(?:\/purge)?))?)?$/
  )
  const isPortfolio = url.pathname === '/api/portfolio'
  if (!isBootstrap && !isPortfolio && !match) return false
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
    const changes = req.method !== 'GET' && req.method !== 'HEAD'
    if (changes && !isSameOriginRequest(req)) {
      sendJson(res, 403, { error: 'Cross-site request blocked.' })
      return true
    }
    if (changes) await recordAuditAttempt({ method: req.method ?? '', path: url.pathname, user: actor.subject, ip: getClientIp(req) })

    if (isPortfolio) {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'GET, HEAD' })
        return true
      }
      const requested = Number(url.searchParams.get('staleDays') ?? DEFAULT_STALE_DAYS)
      const staleDays = Number.isInteger(requested) && requested > 0 && requested <= 3650 ? requested : DEFAULT_STALE_DAYS
      sendJson(res, 200, await portfolio(actor, staleDays))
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
      await recordAudit({ action: 'org.bootstrap', id: 'organization', actor: actor.id, user: actor.subject, ip: getClientIp(req) })
      sendJson(res, 201, { ok: true })
      return true
    }

    const projectId = match?.[1] ? decodeURIComponent(match[1]) : null
    if (projectId && match?.[2] === 'members') return await handleMembers(req, res, url, actor, projectId)
    if (projectId && match?.[2] === 'policy') return await handlePolicy(req, res, actor, projectId)
    if (projectId && match?.[2]?.startsWith('policy/')) return await handlePolicyReview(req, res, actor, projectId, match[2])
    if (projectId && match?.[2]?.startsWith('ownership')) return await handleOwnership(req, res, actor, projectId, match[2])
    if (projectId && match?.[2]?.startsWith('baseline'))
      return await handleBaseline(req, res, actor, projectId, match[2] === 'baseline/decision')
    if (projectId && match?.[2] === 'notifications') return await handleNotifications(req, res, actor, projectId)
    if (projectId && match?.[2] === 'evidence') return await handleEvidence(req, res, actor, projectId)
    if (projectId && match?.[2] === 'ingest-trust') return await handleIngestTrust(req, res, actor, projectId)
    if (projectId && match?.[2]?.startsWith('notification-')) return await handleNotificationSettings(req, res, actor, projectId, match[2])
    if (projectId && match?.[2]?.startsWith('issues')) return await handleIssues(req, res, actor, projectId, match[2])
    if (projectId && match?.[2]?.startsWith('integrations')) return await handleIntegrations(req, res, actor, projectId, match[2])
    if (projectId && match?.[2] === 'ci-scans') return await handleCiScans(req, res, actor, projectId)
    if (projectId && match?.[2] === 'trends') return await handleTrends(req, res, actor, projectId)
    if (projectId && match?.[2] === 'service-tokens') return await handleServiceTokens(req, res, url, actor, projectId)
    if (projectId && match?.[2]?.startsWith('retention')) return await handleRetention(req, res, actor, projectId, match[2])
    if (projectId && (match?.[2] === 'export' || match?.[2]?.startsWith('deletion')))
      return await handleLifecycle(req, res, actor, projectId, match[2])
    if (projectId && match?.[2] === 'rotation') return await handleRotation(req, res, url, actor, projectId)
    if (projectId && match?.[2] === 'team-report') return await handleTeamReport(req, res, url, actor, projectId)
    if (projectId && match?.[2]?.startsWith('review-link/'))
      return await handleReviewLink(req, res, actor, projectId, match[2].slice('review-link/'.length))
    if (projectId && match?.[2] === 'exceptions/decision') return await handleDecision(req, res, actor, projectId)
    if (projectId && match?.[2] === 'exceptions') return await handleExceptions(req, res, url, actor, projectId)
    if (projectId && match?.[2] === 'bulk') return await handleBulk(req, res, actor, projectId)
    if (projectId && match?.[2] === 'inbox') return await handleInbox(req, res, url, actor, projectId)
    if (projectId && match?.[2] === 'views') return await handleViews(req, res, url, actor, projectId)
    if (projectId && match?.[2] === 'assigned') return await handleAssigned(req, res, url, actor, projectId)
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
        await recordAudit({ action: 'project.create', id: project.id, actor: actor.id, user: actor.subject, ip: getClientIp(req) })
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
    if (error instanceof PolicyInvalidError) {
      sendJson(res, 400, { error: error.message, code: 'invalid_policy', errors: error.errors })
      return true
    }
    if (error instanceof ConflictError) {
      sendJson(res, 409, { error: error.message, code: 'conflict', current: { token: error.current } }, { ETag: etag(error.current) })
      return true
    }
    if (error instanceof ProjectError || error instanceof HttpError) {
      sendJson(res, error.status, { error: error.message }, error instanceof HttpError ? error.headers : {})
      return true
    }
    throw error
  }
}

/**
 * Project administrators only: `GET /api/projects/:id/export`, `GET/POST/DELETE .../deletion` (see, ask for, cancel) and
 * `POST .../deletion/purge {confirm: <project id>}` after the grace period.
 */
async function handleLifecycle(
  req: IncomingMessage,
  res: ServerResponse,
  actor: Actor,
  projectId: string,
  which: string
): Promise<boolean> {
  const read = req.method === 'GET' || req.method === 'HEAD'
  const allowed =
    which === 'export' ? read : which === 'deletion' ? read || req.method === 'POST' || req.method === 'DELETE' : req.method === 'POST'
  if (!allowed) {
    sendJson(res, 405, { error: 'Method not allowed' })
    return true
  }
  await authorize(actor, projectId, 'membership.write')
  const record = (action: 'project.export' | 'project.deletion.request' | 'project.deletion.cancel' | 'project.purge') =>
    recordAudit({ action, id: projectId, actor: actor.id, user: actor.subject, ip: getClientIp(req) })
  if (which === 'export') {
    const data = await exportProject(projectId)
    await record('project.export')
    sendJson(res, 200, data)
  } else if (which === 'deletion') {
    if (req.method === 'POST') {
      const state = requestDeletion(projectId, actor.id)
      await record('project.deletion.request')
      sendJson(res, 202, state)
    } else if (req.method === 'DELETE') {
      cancelDeletion(projectId)
      await record('project.deletion.cancel')
      sendJson(res, 200, { ok: true })
    } else sendJson(res, 200, { deletion: deletionState(projectId), onHold: onLegalHold(projectId) })
  } else {
    const body = await readJsonBody<{ confirm?: unknown }>(req, 1_000)
    if (body?.confirm !== projectId) throw new ProjectError(400, 'Send the project id as "confirm".')
    const receipt = await purgeProject(projectId)
    await record('project.purge')
    sendJson(res, 200, receipt)
  }
  return true
}

/**
 * `GET/PUT /api/projects/:id/retention` (the project's limits), `POST .../retention/preview` (the exact list that would be
 * removed) and `POST .../retention/apply {digest}` (removes that list). Reading needs policy.read, the rest policy.write.
 */
async function handleRetention(
  req: IncomingMessage,
  res: ServerResponse,
  actor: Actor,
  projectId: string,
  which: string
): Promise<boolean> {
  const read = req.method === 'GET' || req.method === 'HEAD'
  const allowed = which === 'retention' ? read || req.method === 'PUT' : req.method === 'POST'
  if (!allowed) {
    sendJson(res, 405, { error: 'Method not allowed' }, { Allow: which === 'retention' ? 'GET, HEAD, PUT' : 'POST' })
    return true
  }
  await authorize(actor, projectId, read ? 'policy.read' : 'policy.write')
  const record = (action: 'retention.set' | 'retention.apply', target: string) =>
    recordAudit({ action, id: projectId, target, actor: actor.id, user: actor.subject, ip: getClientIp(req) })
  if (which === 'retention') {
    if (read) sendJson(res, 200, getRetentionPolicy(projectId))
    else {
      const policy = setRetentionPolicy(projectId, await readJsonBody<unknown>(req, 1_000))
      await record('retention.set', JSON.stringify(policy))
      sendJson(res, 200, policy)
    }
    return true
  }
  if (which === 'retention/preview') {
    sendJson(res, 200, planRetention(projectId))
    return true
  }
  const body = await readJsonBody<{ digest?: unknown }>(req, 1_000)
  const plan = await applyRetention(projectId, body?.digest)
  await record('retention.apply', `scans=${plan.scans.length} versions=${plan.versions.length} deliveries=${plan.deliveries.length}`)
  sendJson(res, 200, plan)
  return true
}

/**
 * `GET/PUT /api/projects/:id/ownership` (rules; read needs policy.read, write policy.write, `If-Match` guards the version),
 * `POST .../ownership/preview` (which findings would change owner, optionally for rules in the body) and
 * `POST .../ownership/apply` (administrators; manual assignments are never overridden).
 */
async function handleOwnership(
  req: IncomingMessage,
  res: ServerResponse,
  actor: Actor,
  projectId: string,
  which: string
): Promise<boolean> {
  const rulesFrom = (body: { rules?: unknown } | null): OwnershipRule[] => {
    try {
      return parseOwnershipRules(body?.rules)
    } catch (error) {
      throw new ProjectError(400, error instanceof Error ? error.message : 'The rules are not valid.')
    }
  }
  if (which === 'ownership') {
    const read = req.method === 'GET' || req.method === 'HEAD'
    if (!read && req.method !== 'PUT') {
      sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'GET, HEAD, PUT' })
      return true
    }
    await authorize(actor, projectId, read ? 'policy.read' : 'policy.write')
    if (read) {
      const stored = getOwnershipRules(projectId)
      sendJson(res, 200, stored, { ETag: etag(stored.version) })
      return true
    }
    const body = await readJsonBody<{ rules?: unknown }>(req, 250_000)
    const token = ifMatch(req)
    if (token !== undefined && !/^\d{1,9}$/.test(token)) throw new ProjectError(400, 'If-Match must be the rules version you were given.')
    const stored = setOwnershipRules(projectId, rulesFrom(body), actor.id, token === undefined ? undefined : Number(token))
    await recordAudit({
      action: 'ownership.set',
      id: projectId,
      target: String(stored.version),
      actor: actor.id,
      user: actor.subject,
      ip: getClientIp(req),
    })
    sendJson(res, 200, stored, { ETag: etag(stored.version) })
    return true
  }
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'POST' })
    return true
  }
  const preview = which === 'ownership/preview'
  await authorize(actor, projectId, preview ? 'policy.read' : 'policy.write')
  const body = await readJsonBody<{ rules?: unknown }>(req, 250_000)
  const rules = body && body.rules !== undefined ? rulesFrom(body) : getOwnershipRules(projectId).rules
  if (preview) {
    sendJson(res, 200, previewProjectOwnership(projectId, rules))
    return true
  }
  const applied = applyProjectOwnership(projectId, rules, await membersOf(projectId), actor.id)
  await recordAudit({ action: 'ownership.apply', id: projectId, actor: actor.id, user: actor.subject, ip: getClientIp(req) })
  sendJson(res, 200, applied)
  return true
}

/**
 * `GET/POST /api/projects/:id/baseline` and `POST .../baseline/decision`: the project's approved baseline and the proposals to
 * change it. Anyone who can save proposes (the change summary is computed on the server); a reviewer or administrator
 * approves, never the proposer when separation is required, and only an administrator approves a blanket update.
 */
async function handleBaseline(
  req: IncomingMessage,
  res: ServerResponse,
  actor: Actor,
  projectId: string,
  decision: boolean
): Promise<boolean> {
  if (decision) {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'POST' })
      return true
    }
    const role = await authorize(actor, projectId, 'exception.decide')
    const body = await readJsonBody<{ id?: unknown; decision?: unknown; note?: unknown }>(req, 10_000)
    if (typeof body?.id !== 'string') throw new ProjectError(400, 'id is required.')
    const decided = decideProposal(projectId, body.id, body.decision, actor.id, role, body.note)
    await recordAudit({
      action: 'baseline.decide',
      id: projectId,
      target: `${decided.id}:${decided.state}`,
      actor: actor.id,
      user: actor.subject,
      ip: getClientIp(req),
    })
    sendJson(res, 200, decided)
    return true
  }
  if (req.method === 'GET' || req.method === 'HEAD') {
    await authorize(actor, projectId, 'collection.list')
    sendJson(res, 200, { current: approvedBaseline(projectId).current, proposals: listProposals(projectId) })
    return true
  }
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'GET, HEAD, POST' })
    return true
  }
  await authorize(actor, projectId, 'collection.upload')
  const proposal = proposeBaseline(projectId, await readJsonBody<unknown>(req, 5_000_000), actor.id)
  await recordAudit({
    action: 'baseline.propose',
    id: projectId,
    target: `${proposal.id}:${proposal.digest}`,
    actor: actor.id,
    user: actor.subject,
    ip: getClientIp(req),
  })
  sendJson(res, 201, proposal)
  return true
}

/**
 * `GET /api/projects/:id/review-link/:revisionId`: whether the caller may open this revision. A person who is not a
 * member, a project that does not exist and a revision that does not exist all get the same answer, so a link cannot
 * be used to learn that a project, a collection or a revision exists.
 */
async function handleReviewLink(
  req: IncomingMessage,
  res: ServerResponse,
  actor: Actor,
  projectId: string,
  revisionId: string
): Promise<boolean> {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'GET, HEAD' })
    return true
  }
  const unavailable = () => sendJson(res, 404, { error: 'This review link is not available.' })
  if (!PROJECT_ID.test(projectId) || !REVISION_ID.test(revisionId)) return (unavailable(), true)
  const role = await roleIn(actor, projectId)
  if (!role || !can(role, 'collection.read')) return (unavailable(), true)
  const history = revisionsOfCollection(projectId, revisionId.toLowerCase())
  const revision = history?.revisions.find((item) => item.id === revisionId.toLowerCase())
  if (!history || !revision) return (unavailable(), true)
  const latest = history.revisions[history.revisions.length - 1]
  sendJson(res, 200, {
    projectId,
    revisionId: revision.id,
    seq: revision.seq,
    current: latest?.id === revision.id,
    revisions: history.revisions.length,
  })
  return true
}

/** `GET /api/projects/:id/evidence`: machine readable decision evidence (exceptions, baseline and policy decisions, reviews, unaccepted criticals). */
async function handleEvidence(req: IncomingMessage, res: ServerResponse, actor: Actor, projectId: string): Promise<boolean> {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'GET, HEAD' })
    return true
  }
  await authorize(actor, projectId, 'collection.list')
  sweepExpired(projectId)
  const evidence = decisionEvidence(projectId)
  await recordAudit({ action: 'evidence.export', id: projectId, actor: actor.id, user: actor.subject, ip: getClientIp(req) })
  sendJson(res, 200, evidence)
  return true
}

/**
 * `GET/PUT /api/projects/:id/ingest-trust` (project administrators): the repository, branches and workflow a CI result must
 * come from to be `verified`, and the ids of the signing keys the operator configured (never the secrets).
 */
async function handleIngestTrust(req: IncomingMessage, res: ServerResponse, actor: Actor, projectId: string): Promise<boolean> {
  const read = req.method === 'GET' || req.method === 'HEAD'
  if (!read && req.method !== 'PUT') {
    sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'GET, HEAD, PUT' })
    return true
  }
  await authorize(actor, projectId, read ? 'membership.read' : 'membership.write')
  if (!read) {
    const binding = setBinding(projectId, await readJsonBody(req, 10_000), actor.id)
    await recordAudit({
      action: 'ingest.trust.set',
      id: projectId,
      target: binding.repository,
      actor: actor.id,
      user: actor.subject,
      ip: getClientIp(req),
    })
  }
  sendJson(res, 200, { binding: getBinding(projectId), signingKeys: signingKeyIds(projectId) })
  return true
}

/**
 * `/api/projects/:id/integrations[/<destination>[/test|pause|resume|rotate]]` (project administrators only, for reading as
 * well as changing, since the key state and the failures are operational detail). `GET` lists destinations, `PUT
 * <destination>` saves one (`{id, name, url}`), `DELETE <destination>` removes it, `POST <destination>/test` sends a
 * synthetic event, `/pause` and `/resume` hold and release delivery, `/rotate` selects a configured key (`{keyId,
 * expiresAt?}`). A secret is never accepted or returned, and the address is shown as scheme and host only.
 */
async function handleIntegrations(
  req: IncomingMessage,
  res: ServerResponse,
  actor: Actor,
  projectId: string,
  path: string
): Promise<boolean> {
  const [, destination, action] = path.split('/')
  const read = req.method === 'GET' || req.method === 'HEAD'
  await authorize(actor, projectId, read ? 'membership.read' : 'membership.write')
  const audit = (
    kind: 'integration.set' | 'integration.test' | 'integration.replay' | 'integration.rotate' | 'integration.pause' | 'integration.remove',
    target: string
  ) => recordAudit({ action: kind, id: projectId, target, actor: actor.id, user: actor.subject, ip: getClientIp(req) })
  if (!destination) {
    if (!read) {
      sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'GET, HEAD' })
      return true
    }
    sendJson(res, 200, { destinations: listDestinations(projectId) })
    return true
  }
  if (!action) {
    if (req.method === 'PUT') {
      const body = await readJsonBody<Record<string, unknown>>(req, 10_000)
      const saved = saveDestination(projectId, { ...body, id: destination }, actor.id)
      await audit('integration.set', destination)
      sendJson(res, 200, { destination: saved })
      return true
    }
    if (req.method === 'DELETE') {
      removeDestination(projectId, destination, actor.id)
      await audit('integration.remove', destination)
      sendJson(res, 200, { removed: destination })
      return true
    }
    sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'PUT, DELETE' })
    return true
  }
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'POST' })
    return true
  }
  if (action === 'test') {
    const result = await testDestination(projectId, destination, actor.id)
    await audit('integration.test', destination)
    sendJson(res, 200, { test: result })
    return true
  }
  if (action === 'pause' || action === 'resume') {
    const updated = setPaused(projectId, destination, action === 'pause', actor.id)
    await audit('integration.pause', `${destination}:${action}`)
    sendJson(res, 200, { destination: updated })
    return true
  }
  if (action === 'replay') {
    const replayBody = await readJsonBody<{ eventId?: unknown }>(req, 1_000).catch(() => ({}) as { eventId?: unknown })
    const replayed = replayDead(projectId, destination, replayBody)
    await audit('integration.replay', `${destination}:${replayed.requeued}`)
    sendJson(res, 200, replayed)
    return true
  }
  const body = await readJsonBody<{ keyId?: unknown; expiresAt?: unknown }>(req, 2_000)
  const rotated = rotateKey(projectId, destination, body, actor.id)
  await audit('integration.rotate', destination)
  sendJson(res, 200, { destination: rotated })
  return true
}

/**
 * Notification settings, for the signed-in member only (their own preferences and their own notices):
 * `GET/PUT /notification-preferences`, `POST /notification-feed` (what is new for me, now) and `POST /notification-digest`
 * (what was held for me, once). `GET/PUT /notification-webhooks` is the project level choice of event types forwarded to
 * webhook destinations, for administrators. The unfiltered list stays at `GET /notifications`, and none of this changes
 * the audit log.
 */
async function handleNotificationSettings(
  req: IncomingMessage,
  res: ServerResponse,
  actor: Actor,
  projectId: string,
  path: string
): Promise<boolean> {
  const kind = path.slice('notification-'.length)
  const read = req.method === 'GET' || req.method === 'HEAD'
  if (kind === 'webhooks') {
    await authorize(actor, projectId, read ? 'membership.read' : 'membership.write')
    if (!read) {
      if (req.method !== 'PUT') {
        sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'GET, HEAD, PUT' })
        return true
      }
      const body = await readJsonBody<{ types?: unknown }>(req, 5_000)
      setWebhookTypes(projectId, body.types, actor.id)
      await recordAudit({ action: 'webhooks.set', id: projectId, actor: actor.id, user: actor.subject, ip: getClientIp(req) })
    }
    sendJson(res, 200, { types: getWebhookTypes(projectId) })
    return true
  }
  await authorize(actor, projectId, 'project.read')
  if (kind === 'preferences') {
    if (!read && req.method !== 'PUT') {
      sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'GET, HEAD, PUT' })
      return true
    }
    if (!read) {
      setPreferences(projectId, actor.id, await readJsonBody(req, 5_000))
      await recordAudit({ action: 'preferences.set', id: projectId, actor: actor.id, user: actor.subject, ip: getClientIp(req) })
    }
    sendJson(res, 200, getPreferences(projectId, actor.id))
    return true
  }
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'POST' })
    return true
  }
  if (kind === 'feed') {
    sendJson(res, 200, await evaluate(projectId, actor))
    return true
  }
  const body = await readJsonBody<{ onlyIfDue?: unknown }>(req, 1_000).catch(() => ({}) as { onlyIfDue?: unknown })
  sendJson(res, 200, { digest: await digestFor(projectId, actor, { onlyIfDue: body.onlyIfDue === true }) })
  return true
}

/**
 * `/api/projects/:id/issues` (project administrators): `GET` lists the issues PostScope made, `POST /preview {provider?, repo,
 * workflowIds}` shows what publishing would create or update and returns a digest, `POST /publish {repo, workflowIds,
 * previewDigest}` publishes exactly that. A digest that no longer matches is refused (409). Local findings are never changed.
 */
async function handleIssues(req: IncomingMessage, res: ServerResponse, actor: Actor, projectId: string, path: string): Promise<boolean> {
  const step = path.split('/')[1]
  const read = req.method === 'GET' || req.method === 'HEAD'
  if (!step) {
    if (!read) {
      sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'GET, HEAD' })
      return true
    }
    await authorize(actor, projectId, 'policy.write')
    sendJson(res, 200, { links: listIssueLinks(projectId) })
    return true
  }
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'POST' })
    return true
  }
  await authorize(actor, projectId, 'policy.write')
  const body = await readJsonBody<{ provider?: unknown; repo?: unknown; workflowIds?: unknown; previewDigest?: unknown }>(req, 20_000)
  const gitlab = body.provider === 'gitlab'
  if (body.provider !== undefined && body.provider !== 'github' && !gitlab)
    throw new ProjectError(400, 'The provider must be github or gitlab.')
  if (step === 'preview') {
    sendJson(res, 200, { preview: (gitlab ? previewGitLabIssues : previewIssues)(projectId, body.repo, body.workflowIds) })
    return true
  }
  const result = await (gitlab ? publishGitLabIssues : publishIssues)(
    projectId,
    { repo: body.repo, workflowIds: body.workflowIds, previewDigest: body.previewDigest },
    actor.id
  )
  await recordAudit({
    action: 'issue.publish',
    id: projectId,
    target: `${String(body.repo).slice(0, 100)}:${result.outcomes.length}`,
    actor: actor.id,
    user: actor.subject,
    ip: getClientIp(req),
  })
  sendJson(res, 200, result)
  return true
}

/** `GET /api/projects/:id/ci-scans`: scan summaries reported by CI, each with its trust label. Counts and coordinates only. */
async function handleCiScans(req: IncomingMessage, res: ServerResponse, actor: Actor, projectId: string): Promise<boolean> {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'GET, HEAD' })
    return true
  }
  await authorize(actor, projectId, 'collection.list')
  sendJson(res, 200, { scans: listCiScans(projectId) })
  return true
}

/** `GET /api/projects/:id/trends`: comparable differences between stored CI scans, per collection. */
async function handleTrends(req: IncomingMessage, res: ServerResponse, actor: Actor, projectId: string): Promise<boolean> {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'GET, HEAD' })
    return true
  }
  await authorize(actor, projectId, 'collection.list')
  sendJson(res, 200, projectTrends(projectId))
  return true
}

/**
 * `/api/projects/:id/service-tokens` (project administrators): `GET` lists tokens (label, scopes, expiry, last use, never a
 * secret), `POST {name, scopes?, lifetimeDays?}` creates one and returns the secret once, `POST ?rotate=<id>` replaces a
 * token (optional `graceHours`), `DELETE ?id=` revokes it at once.
 */
async function handleServiceTokens(req: IncomingMessage, res: ServerResponse, url: URL, actor: Actor, projectId: string): Promise<boolean> {
  const read = req.method === 'GET' || req.method === 'HEAD'
  if (!read && req.method !== 'POST' && req.method !== 'DELETE') {
    sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'GET, HEAD, POST, DELETE' })
    return true
  }
  await authorize(actor, projectId, read ? 'membership.read' : 'membership.write')
  const audit = (action: 'service_token.create' | 'service_token.rotate' | 'service_token.revoke', target: string) =>
    recordAudit({ action, id: projectId, target, actor: actor.id, user: actor.subject, ip: getClientIp(req) })
  if (read) {
    sendJson(res, 200, { tokens: listServiceTokens(projectId) })
    return true
  }
  if (req.method === 'DELETE') {
    const revoked = revokeServiceToken(projectId, url.searchParams.get('id') ?? '', actor.id)
    await audit('service_token.revoke', revoked.id)
    sendJson(res, 200, revoked)
    return true
  }
  const body = await readJsonBody<Record<string, unknown>>(req, 10_000)
  const rotate = url.searchParams.get('rotate')
  if (rotate) {
    const rotated = rotateServiceToken(projectId, rotate, actor.id, { graceHours: body?.graceHours, lifetimeDays: body?.lifetimeDays })
    await audit('service_token.rotate', `${rotated.previous.id}>${rotated.record.id}`)
    sendJson(res, 201, rotated, { 'Cache-Control': 'no-store' })
    return true
  }
  const created = createServiceToken(projectId, body, actor.id)
  await audit('service_token.create', created.record.id)
  sendJson(res, 201, created, { 'Cache-Control': 'no-store' })
  return true
}

/**
 * `GET /api/projects/:id/rotation[?workflow=<id>]` lists rotation records and, for one occurrence, the guidance for its
 * credential. `POST` records that a person acknowledged or completed a rotation (`{workflowId, state, note?, reference?}`).
 * A record never changes the finding's status and never holds a credential; PostScope does not contact the provider.
 */
async function handleRotation(req: IncomingMessage, res: ServerResponse, url: URL, actor: Actor, projectId: string): Promise<boolean> {
  const read = req.method === 'GET' || req.method === 'HEAD'
  if (!read && req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'GET, HEAD, POST' })
    return true
  }
  await authorize(actor, projectId, read ? 'collection.list' : 'collection.upload')
  if (read) {
    const workflow = url.searchParams.get('workflow') ?? undefined
    sendJson(res, 200, {
      records: listRotations(projectId, workflow),
      ...(workflow ? { guidance: guidanceFor(projectId, workflow) } : {}),
    })
    return true
  }
  const body = await readJsonBody<{ workflowId?: unknown }>(req, 10_000)
  if (typeof body?.workflowId !== 'string') {
    sendJson(res, 400, { error: 'workflowId is required.' })
    return true
  }
  const record = recordRotation(projectId, body.workflowId, body, actor.id)
  await recordAudit({
    action: 'rotation.record',
    id: projectId,
    target: `${record.workflowId}:${record.state}`,
    actor: actor.id,
    user: actor.subject,
    ip: getClientIp(req),
  })
  sendJson(res, 201, record)
  return true
}

/**
 * `GET /api/projects/:id/team-report?collection=<revision id>&profile=internal|external&format=json|markdown`: unresolved
 * findings, owners, due dates, accepted risks, approval validity and freshness for one collection. Read only and free of
 * evidence. Anyone who can list the project's collections may read it.
 */
async function handleTeamReport(req: IncomingMessage, res: ServerResponse, url: URL, actor: Actor, projectId: string): Promise<boolean> {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'GET, HEAD' })
    return true
  }
  await authorize(actor, projectId, 'collection.list')
  sweepExpired(projectId)
  const recordId = (url.searchParams.get('collection') ?? '').toLowerCase()
  if (!REVISION_ID.test(recordId)) {
    sendJson(res, 400, { error: 'collection must be a revision id.' })
    return true
  }
  const profileParam = url.searchParams.get('profile') ?? 'internal'
  if (!isReportProfile(profileParam)) {
    sendJson(res, 400, { error: 'profile must be internal or external.' })
    return true
  }
  const format = url.searchParams.get('format') ?? 'json'
  if (format !== 'json' && format !== 'markdown') {
    sendJson(res, 400, { error: 'format must be json or markdown.' })
    return true
  }
  const gate = reviewGateFor(projectId, recordId)
  const privacy = { profile: profileParam }
  const report = buildTeamReport({
    projectId,
    collectionId: gate.current.collectionId,
    revision: gate.current.revision,
    current: gate.current,
    occurrences: listOccurrences(projectId, gate.current.collectionId),
    exceptions: listExceptions(projectId),
    rotations: latestRotationStates(projectId),
    gate,
    generatedAt: new Date(),
    privacy,
  })
  await recordAudit({
    action: 'report.export',
    id: projectId,
    target: `${recordId}:${profileParam}:${format}`,
    actor: actor.id,
    user: actor.subject,
    ip: getClientIp(req),
  })
  if (format === 'markdown') {
    res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8', 'Cache-Control': 'no-store' })
    res.end(teamReportMarkdown(report, privacy))
    return true
  }
  sendJson(res, 200, report)
  return true
}

/** `GET /api/projects/:id/notifications`: the caller's in-app notices about expired and expiring exceptions. */
async function handleNotifications(req: IncomingMessage, res: ServerResponse, actor: Actor, projectId: string): Promise<boolean> {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'GET, HEAD' })
    return true
  }
  await authorize(actor, projectId, 'collection.list')
  sweepExpired(projectId)
  sendJson(res, 200, { notices: exceptionNotices(projectId, actor) })
  return true
}

/**
 * `POST /api/projects/:id/exceptions/decision`: approve, reject or revoke a request. Needs the reviewer or administrator
 * role in the project, checked on this request, and the requester cannot decide on their own request unless the
 * deployment turns separation off (`EXCEPTION_REQUIRE_SEPARATION=false`). The client sends only the decision; the status
 * of the findings is never taken from the client.
 */
async function handleDecision(req: IncomingMessage, res: ServerResponse, actor: Actor, projectId: string): Promise<boolean> {
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'POST' })
    return true
  }
  await authorize(actor, projectId, 'exception.decide')
  const body = await readJsonBody<{ id?: unknown; decision?: unknown; note?: unknown }>(req, 10_000)
  if (typeof body?.id !== 'string') throw new ProjectError(400, 'id is required.')
  const decided = decideException(projectId, body.id, body.decision, actor.id, body.note)
  await recordAudit({
    action: 'exception.decide',
    id: projectId,
    target: `${decided.id}:${decided.state}`,
    actor: actor.id,
    user: actor.subject,
    ip: getClientIp(req),
  })
  sendJson(res, 200, decided)
  return true
}

/**
 * `GET/POST/DELETE /api/projects/:id/exceptions`: requests to accept the risk of named findings until a date. Anyone who can
 * save to the project may request; a request never suppresses a finding. `DELETE ?id=` withdraws the caller's own request.
 */
async function handleExceptions(req: IncomingMessage, res: ServerResponse, url: URL, actor: Actor, projectId: string): Promise<boolean> {
  const read = req.method === 'GET' || req.method === 'HEAD'
  if (!read && req.method !== 'POST' && req.method !== 'DELETE') {
    sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'GET, HEAD, POST, DELETE' })
    return true
  }
  await authorize(actor, projectId, read ? 'collection.list' : 'collection.upload')
  sweepExpired(projectId)
  if (read) {
    sendJson(res, 200, { exceptions: listExceptions(projectId, url.searchParams.get('state') ?? undefined) })
    return true
  }
  if (req.method === 'DELETE') {
    sendJson(res, 200, withdrawException(projectId, url.searchParams.get('id') ?? '', actor.id))
    return true
  }
  const body = await readJsonBody<Record<string, unknown>>(req, 50_000)
  try {
    const created = requestException(projectId, body ?? {}, actor.id)
    await recordAudit({
      action: 'exception.request',
      id: projectId,
      target: created.id,
      actor: actor.id,
      user: actor.subject,
      ip: getClientIp(req),
    })
    sendJson(res, 201, created)
  } catch (error) {
    if (error instanceof ExceptionInvalidError) {
      sendJson(res, 400, { error: error.message, problems: error.problems })
      return true
    }
    throw error
  }
  return true
}

/**
 * `POST /api/projects/:id/bulk`: one status or owner change for many findings, chosen by `targets` or by a `query`.
 * `dryRun: true` only previews. The role is checked for the project, each finding is rechecked on its own, and the
 * answer lists every failure with a reason and a retry list; it is never reported as all or nothing.
 */
async function handleBulk(req: IncomingMessage, res: ServerResponse, actor: Actor, projectId: string): Promise<boolean> {
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'POST' })
    return true
  }
  const body = await readJsonBody<{ action?: unknown; targets?: unknown; query?: unknown; dryRun?: unknown }>(req, 100_000)
  await authorize(actor, projectId, body?.dryRun === true ? 'collection.list' : 'collection.upload')
  const outcome = bulkTriage(projectId, body ?? {}, { subject: actor.subject, groups: actor.groups }, await membersOf(projectId), actor.id)
  if (!outcome.dryRun)
    await recordAudit({
      action: 'bulk.triage',
      id: projectId,
      target: `applied:${outcome.applied};failed:${outcome.failed}`,
      actor: actor.id,
      user: actor.subject,
      ip: getClientIp(req),
    })
  sendJson(res, 200, outcome)
  return true
}

/**
 * `GET /api/projects/:id/inbox`: findings of the project that need attention, filtered on the server by owner, status,
 * severity, rule and the presets new, unowned and overdue (query string, or `view=<id>` for a saved view).
 */
async function handleInbox(req: IncomingMessage, res: ServerResponse, url: URL, actor: Actor, projectId: string): Promise<boolean> {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'GET, HEAD' })
    return true
  }
  await authorize(actor, projectId, 'collection.list')
  sweepExpired(projectId)
  const members = await membersOf(projectId)
  const viewId = url.searchParams.get('view')
  let view: SavedView | null = null
  let query: InboxQuery
  try {
    if (viewId) {
      view = getView(projectId, viewId, actor.id)
      if (!view) throw new ProjectError(404, 'This saved view does not exist or is not shared with you.')
      query = view.query
    } else query = inboxQueryFromParams(url.searchParams)
  } catch (error) {
    if (error instanceof ProjectError) throw error
    throw new ProjectError(400, error instanceof Error ? error.message : 'The filter is not valid.')
  }
  const limit = Number(url.searchParams.get('limit') ?? 50)
  const offset = Number(url.searchParams.get('offset') ?? 0)
  const { items, total } = runInbox(projectId, query, { subject: actor.subject, groups: actor.groups }, members, {
    limit: Number.isFinite(limit) ? limit : 50,
    offset: Number.isFinite(offset) ? offset : 0,
  })
  const stale = staleParts(query, members)
  sendJson(res, 200, {
    view: view ?? undefined,
    query,
    items,
    total,
    stale,
    empty: total === 0,
    hint:
      total === 0
        ? stale.length
          ? 'This view refers to things that no longer exist; edit the filters.'
          : 'Nothing matches. Clear a filter to see more.'
        : undefined,
  })
  return true
}

/** `GET/POST/DELETE /api/projects/:id/views`: the caller's saved views and the shared ones. Only reviewers and administrators share. */
async function handleViews(req: IncomingMessage, res: ServerResponse, url: URL, actor: Actor, projectId: string): Promise<boolean> {
  const role = await authorize(actor, projectId, 'collection.list')
  if (req.method === 'GET' || req.method === 'HEAD') {
    sendJson(res, 200, { views: listViews(projectId, actor.id) })
    return true
  }
  if (req.method === 'POST') {
    const body = await readJsonBody<{ name?: unknown; query?: unknown; shared?: unknown }>(req, 20_000)
    if (body?.shared === true && role !== 'reviewer' && role !== 'admin')
      throw new ProjectError(403, 'Only reviewers and administrators can share a view.')
    sendJson(res, 201, createView(projectId, actor.id, body ?? {}))
    return true
  }
  if (req.method === 'DELETE') {
    const id = url.searchParams.get('id') ?? ''
    if (!deleteView(projectId, id, actor.id, role === 'admin')) throw new ProjectError(404, 'View not found')
    sendJson(res, 200, { ok: true })
    return true
  }
  sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'GET, HEAD, POST, DELETE' })
  return true
}

/**
 * Reviewed policy changes. `GET/POST .../policy/drafts` lists and creates drafts (a draft never changes the active policy; its
 * affected rules and sample scan delta are computed on the server). `POST .../policy/drafts/decision` activates (reviewer or
 * administrator, not the author when separation is required), refuses or withdraws a draft. `POST .../policy/rollback`
 * (administrators) publishes an earlier version again as a new one.
 */
async function handlePolicyReview(
  req: IncomingMessage,
  res: ServerResponse,
  actor: Actor,
  projectId: string,
  which: string
): Promise<boolean> {
  if (which === 'policy/drafts') {
    if (req.method === 'GET' || req.method === 'HEAD') {
      await authorize(actor, projectId, 'policy.read')
      sendJson(res, 200, { drafts: listDrafts(projectId) })
      return true
    }
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'GET, HEAD, POST' })
      return true
    }
    await authorize(actor, projectId, 'collection.upload')
    const body = await readJsonBody<{ policy?: unknown }>(req, 250_000)
    sendJson(res, 201, await createDraft(projectId, body?.policy, actor.id))
    return true
  }
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'POST' })
    return true
  }
  if (which === 'policy/drafts/decision') {
    const body = await readJsonBody<{ id?: unknown; decision?: unknown; note?: unknown }>(req, 10_000)
    await authorize(actor, projectId, body?.decision === 'withdraw' ? 'collection.upload' : 'exception.decide')
    if (typeof body?.id !== 'string') throw new ProjectError(400, 'id is required.')
    const result = decideDraft(projectId, body.id, body.decision, actor.id, body.note)
    await recordAudit({
      action: 'policy.decide',
      id: projectId,
      target: `${result.draft.id}:${result.draft.state}`,
      role: result.draft.digest,
      actor: actor.id,
      user: actor.subject,
      ip: getClientIp(req),
    })
    sendJson(res, 200, result)
    return true
  }
  if (which === 'policy/rollback') {
    await authorize(actor, projectId, 'policy.write')
    const body = await readJsonBody<{ version?: unknown }>(req, 10_000)
    if (!Number.isInteger(body?.version)) throw new ProjectError(400, 'version must be a whole number.')
    const token = ifMatch(req)
    const published = rollbackPolicy(projectId, body!.version as number, actor.id, token === undefined ? undefined : Number(token))
    await recordAudit({
      action: 'policy.set',
      id: projectId,
      target: `version:${published.version}`,
      role: published.digest,
      actor: actor.id,
      user: actor.subject,
      ip: getClientIp(req),
    })
    sendJson(res, 200, { published, version: published.version })
    return true
  }
  sendJson(res, 404, { error: 'Not found' })
  return true
}

/** `GET /api/projects/:id/assigned`: open work assigned to the caller (or to a person, for reviewers) and their teams. */
async function handleAssigned(req: IncomingMessage, res: ServerResponse, url: URL, actor: Actor, projectId: string): Promise<boolean> {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'GET, HEAD' })
    return true
  }
  const role = await authorize(actor, projectId, 'collection.list')
  const asked = url.searchParams.get('owner')
  let who = { subject: actor.subject, groups: actor.groups }
  if (asked && asked !== 'me') {
    if (role !== 'admin' && role !== 'reviewer')
      throw new ProjectError(403, "Only reviewers and administrators can look at another person's work.")
    who = { subject: asked, groups: [] }
  }
  const members = await membersOf(projectId)
  const items = assignedTo(projectId, who).map((item) => ({
    ...item,
    ownerState: ownerState(item.owner, members),
    overdue: isOverdue(item.dueDate, item.status ?? 'open'),
  }))
  sendJson(res, 200, { items })
  return true
}

/** `GET/PUT /api/projects/:id/policy`: the project's published policy. Reading needs policy.read, publishing policy.write. */
async function handlePolicy(req: IncomingMessage, res: ServerResponse, actor: Actor, projectId: string): Promise<boolean> {
  const read = req.method === 'GET' || req.method === 'HEAD'
  if (!read && req.method !== 'PUT') {
    sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'GET, HEAD, PUT' })
    return true
  }
  await authorize(actor, projectId, read ? 'policy.read' : 'policy.write')
  if (read) {
    const published = getProjectPolicy(projectId)
    sendJson(
      res,
      200,
      { published, history: projectPolicyHistory(projectId), version: published?.version ?? 0 },
      { ETag: etag(published?.version ?? 0) }
    )
    return true
  }
  const body = await readJsonBody<{ policy?: unknown }>(req, 250_000)
  const token = ifMatch(req)
  if (token !== undefined && !/^\d{1,9}$/.test(token)) throw new ProjectError(400, 'If-Match must be the policy version you were given.')
  const published = setProjectPolicy(projectId, body?.policy, actor.id, token === undefined ? undefined : Number(token))
  await recordAudit({
    action: 'policy.set',
    id: projectId,
    target: `version:${published.version}`,
    role: published.digest,
    actor: actor.id,
    user: actor.subject,
    ip: getClientIp(req),
  })
  sendJson(res, 200, { published, version: published.version }, { ETag: etag(published.version) })
  return true
}

function principalOf(source: { subject?: unknown; group?: unknown }): Principal {
  if (typeof source.group === 'string' && source.group.trim()) return { type: 'group', group: source.group.trim() }
  if (typeof source.subject === 'string' && source.subject.trim()) {
    const subject = source.subject.trim().toLowerCase()
    return { type: 'user', subject, actorId: actorId('proxy', subject) }
  }
  throw new ProjectError(400, 'Name a person (subject) or a group.')
}

/** `GET/PUT/DELETE /api/projects/:id/members`: who has which role. Needs membership.read and membership.write. */
async function handleMembers(req: IncomingMessage, res: ServerResponse, url: URL, actor: Actor, projectId: string): Promise<boolean> {
  const read = req.method === 'GET' || req.method === 'HEAD'
  await authorize(actor, projectId, read ? 'membership.read' : 'membership.write')
  const audit = (action: 'member.set' | 'member.remove', target: string, role?: string) =>
    recordAudit({ action, id: projectId, target, role, actor: actor.id, user: actor.subject, ip: getClientIp(req) })
  if (read) {
    const all = await membersOf(projectId)
    const members = all.map((m) => ({
      subject: m.subject || undefined,
      group: m.group,
      role: m.role,
      addedAt: m.addedAt,
    }))
    const token = membersToken(all)
    sendJson(res, 200, { members, token }, { ETag: etag(token) })
    return true
  }
  if (req.method === 'PUT') {
    const body = await readJsonBody<{ subject?: unknown; group?: unknown; role?: unknown }>(req, 10_000)
    const role = body?.role as ProjectRole
    if (!PROJECT_ROLES.includes(role)) throw new ProjectError(400, `Role must be one of ${PROJECT_ROLES.join(', ')}.`)
    const principal = principalOf(body ?? {})
    await setMembership(projectId, principal, role, actor.id, ifMatch(req))
    const token = membersToken(await membersOf(projectId))
    await audit('member.set', principal.type === 'group' ? `group:${principal.group}` : principal.subject, role)
    sendJson(res, 200, { ok: true, token }, { ETag: etag(token) })
    return true
  }
  if (req.method === 'DELETE') {
    const principal = principalOf({
      subject: url.searchParams.get('subject') ?? undefined,
      group: url.searchParams.get('group') ?? undefined,
    })
    const removed = await removeMembership(projectId, principal, ifMatch(req))
    // Removing a person ends their sessions, so nothing they loaded stays usable and the next sign-in is evaluated afresh.
    if (removed && principal.type === 'user') oidcSessions().revokeSubject(principal.subject)
    if (removed) await audit('member.remove', principal.type === 'group' ? `group:${principal.group}` : principal.subject)
    const token = membersToken(await membersOf(projectId))
    sendJson(res, removed ? 200 : 404, { ok: removed, token }, { ETag: etag(token) })
    return true
  }
  sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'GET, HEAD, PUT, DELETE' })
  return true
}
