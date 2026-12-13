import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  assignOccurrence,
  assignmentHistory,
  listOccurrences,
  occurrenceCounts,
  parseSeenOccurrences,
  reconcileRevision,
  setOccurrenceStatus,
  statusHistory,
} from './occurrenceStore'
import {
  LibraryError,
  deleteCollection,
  getCollection,
  libraryEncryptionStatus,
  isValidCollectionId,
  listCollections,
  listCollectionsPage,
  type ListSort,
  saveCollection,
  withLibraryScope,
  currentLibraryProject,
  sanitizeCollectionName,
} from './libraryStore'
import { getAppVersion } from './appVersion'
import { requestActor, requestSession } from './identity'
import { authorize, projectsInUse, type Action } from './permissions'
import { CONFLICT_MESSAGE, etag, ifMatch } from './concurrency'
import { ProjectError, membersOf, roleIn } from './projectStore'
import { sweepExpired } from './exceptionStore'
import { findingTimeline } from './findingTimeline'
import { listReviews, recordReview, reviewGateFor } from './reviewStore'
import { addNote, listNotes, removeNote } from './findingNotes'
import { isMember, isOverdue, ownerState, parseDueDate, parseOwner, type FindingOwner } from '../src/lib/findingOwner'
import {
  decorationFor,
  forgetRevision,
  parseProvenance,
  parseTags,
  recordIdsWithTag,
  recordRevision,
  repairProvenance,
  collectionState,
  renameLogicalCollection,
  type Guarded,
  revisionOf,
  revisionsOfCollection,
  setTags,
  supersededRecordIds,
} from './revisions'
import { getOidcSettings, teamIdentityActive } from './oidc'
import { getExternalLinksConfig } from './externalLinksConfig'
import { isPublicLandingEnabled } from './landingConfig'
import { getLoggingMode, isLibraryVisible, isUploadAllowed } from './loggingConfig'
import { HttpError, readJsonBody, sendJson } from './http'
import { checkRateLimit, getClientIp, getProxyUser, isSameOriginRequest } from './security'
import { recordAudit, recordAuditAttempt } from './auditLog'
import { readiness } from './readiness'
import {
  getAuditPolicy,
  getPolicyMode,
  getRequiredRules,
  getMaxCollectionBytes,
  getScoreWeights,
  isHealthVersionExposed,
  isLibraryDeleteAllowed,
  isLibraryRedactionEnabled,
  getInternalIdentifiers,
  getLibraryLimits,
} from './runtimeConfig'
import { errorFields, log } from './logger'
import { redactCollection } from '../src/lib/redaction'

const startedAt = Date.now()
/** The deprecated unpaged list returns at most this many records. */
const LEGACY_LIST_CAP = 500

function requestIdOf(res: ServerResponse): string | undefined {
  const value = res.getHeader('X-Request-Id')
  return typeof value === 'string' ? value : undefined
}

function sendError(res: ServerResponse, error: unknown): void {
  if (error instanceof ProjectError) {
    sendJson(res, error.status, { error: error.message })
    return
  }
  if (error instanceof HttpError || error instanceof LibraryError) {
    sendJson(res, error.status, { error: error.message }, error instanceof HttpError ? error.headers : {})
    return
  }
  const requestId = requestIdOf(res)
  log.error('Unhandled API error', { requestId, ...errorFields(error) })
  // Never echo internal error messages (paths, stack details) to clients.
  sendJson(res, 500, { error: 'Unexpected server error.', requestId })
}

function isReadMethod(method: string | undefined): boolean {
  return method === 'GET' || method === 'HEAD'
}

export async function handleConfigApi(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
  if (url.pathname !== '/api/config') return false
  if (!isReadMethod(req.method)) {
    sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'GET, HEAD' })
    return true
  }
  sendJson(res, 200, {
    appVersion: getAppVersion(),
    loggingMode: getLoggingMode(),
    publicLandingPage: isPublicLandingEnabled(),
    ...getExternalLinksConfig(),
    maxCollectionBytes: getMaxCollectionBytes(),
    libraryAllowDelete: isLibraryDeleteAllowed(),
    libraryRedactSecrets: isLibraryRedactionEnabled(),
    libraryEncrypted: libraryEncryptionStatus().enabled,
    libraryRetentionDays: getLibraryLimits().retentionDays,
    teamIdentity: teamIdentityActive(),
    claimsMaxAgeMinutes: teamIdentityActive() ? Math.round((getOidcSettings()?.claimsMaxAgeMs ?? 0) / 60_000) || null : null,
    internalIdentifiers: getInternalIdentifiers(),
    auditPolicy: getAuditPolicy(),
    policyMode: getPolicyMode(),
    requiredRules: getRequiredRules(),
    scoreWeights: getScoreWeights(),
  })
  return true
}

/** Who the server resolved for this request. Offline analysis never calls it; team screens do. */
export async function handleIdentityApi(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
  if (url.pathname !== '/api/me') return false
  if (!isReadMethod(req.method)) {
    sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'GET, HEAD' })
    return true
  }
  const actor = requestActor(req)
  if (!actor) {
    sendJson(res, teamIdentityActive() ? 401 : 404, { error: teamIdentityActive() ? 'Authentication required.' : 'Not found' })
    return true
  }
  sendJson(res, 200, {
    actor: { id: actor.id, subject: actor.subject, groups: actor.groups, source: actor.source },
    ...(requestSession(req)?.data.csrf ? { csrfToken: requestSession(req)?.data.csrf } : {}),
  })
  return true
}

/** Liveness: the process answers. No I/O, so a slow or full disk never makes it look dead. Exempt from auth. */
export async function handleHealthApi(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
  if (url.pathname !== '/api/health' && url.pathname !== '/api/ready') return false
  if (!isReadMethod(req.method)) {
    sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'GET, HEAD' })
    return true
  }
  if (url.pathname === '/api/health') {
    sendJson(res, 200, {
      status: 'ok',
      ...(isHealthVersionExposed() ? { version: getAppVersion() } : {}),
      uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
    })
    return true
  }
  // Readiness: schema, encryption, volume, capacity and audit. Bounded, cached briefly, check names and reason codes only.
  const report = await readiness()
  sendJson(res, report.ready ? 200 : 503, { status: report.ready ? 'ready' : 'not_ready', checks: report.checks })
  return true
}

interface SaveBody {
  rawJson?: unknown
  name?: unknown
  requestCount?: unknown
}

function expectedVersion(req: IncomingMessage): number | undefined {
  const token = ifMatch(req)
  if (token === undefined) return undefined
  if (!/^\d{1,9}$/.test(token)) throw new ProjectError(400, 'If-Match must be the revision token you were given.')
  return Number(token)
}

function sendGuarded(res: ServerResponse, outcome: Guarded): void {
  if (outcome.status === 'missing') sendJson(res, 404, { error: 'Collection not found' })
  else if (outcome.status === 'conflict')
    sendJson(
      res,
      409,
      { error: CONFLICT_MESSAGE, code: 'conflict', current: { name: outcome.name, tags: outcome.tags, version: outcome.version } },
      { ETag: etag(outcome.version) }
    )
  else sendJson(res, 200, { ok: true, version: outcome.version }, { ETag: etag(outcome.version) })
}

export async function handleLibraryApi(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
  if (url.pathname !== '/api/collections' && !url.pathname.startsWith('/api/collections/')) return false
  // With team identity and at least one project, every library call names a project, passes the role check and runs
  // inside that project's own storage.
  const actor = requestActor(req)
  try {
    if (actor && (await projectsInUse())) {
      const withId =
        /^\/api\/collections\/[^/]+(\/revisions|\/tags|\/repairs|\/reviews(?:\/gate)?|\/occurrences|\/occurrences\/(?:status|owner|notes|timeline))?$/.test(
          url.pathname
        )
      const action: Action =
        req.method === 'POST' || req.method === 'PATCH' || req.method === 'PUT'
          ? 'collection.upload'
          : req.method === 'DELETE'
            ? 'collection.delete'
            : withId
              ? 'collection.read'
              : 'collection.list'
      const projectId = url.searchParams.get('project')
      await authorize(actor, projectId, action)
      return await withLibraryScope(projectId, () => runLibraryApi(req, res, url))
    }
  } catch (error) {
    sendError(res, error)
    return true
  }
  return runLibraryApi(req, res, url)
}

async function runLibraryApi(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
  const idMatch =
    url.pathname.match(/^\/api\/collections\/([^/]+)$/) ??
    url.pathname.match(
      /^\/api\/collections\/([^/]+)\/(?:revisions|tags|repairs|reviews|reviews\/gate|occurrences|occurrences\/status|occurrences\/owner|occurrences\/notes|occurrences\/timeline)$/
    )
  const wantsOccurrences = /\/occurrences$/.test(url.pathname)
  const wantsStatus = /\/occurrences\/status$/.test(url.pathname)
  const wantsOwner = /\/occurrences\/owner$/.test(url.pathname)
  const wantsNotes = /\/occurrences\/notes$/.test(url.pathname)
  const wantsTimeline = /\/occurrences\/timeline$/.test(url.pathname)
  const wantsReviews = /\/reviews$/.test(url.pathname)
  const wantsReviewGate = /\/reviews\/gate$/.test(url.pathname)
  const wantsRevisions = /\/revisions$/.test(url.pathname)
  const wantsRepairs = /\/repairs$/.test(url.pathname)
  const wantsTags = /\/tags$/.test(url.pathname)
  let id: string | null = null
  if (idMatch) {
    try {
      id = decodeURIComponent(idMatch[1])
    } catch {
      sendJson(res, 400, { error: 'Invalid collection id.' })
      return true
    }
  } else if (url.pathname !== '/api/collections') {
    sendJson(res, 404, { error: 'Not found' })
    return true
  }

  if (id !== null && !isValidCollectionId(id)) {
    sendJson(res, 400, { error: 'Invalid collection id.' })
    return true
  }

  try {
    const mutating = ['POST', 'DELETE', 'PATCH', 'PUT'].includes(req.method ?? '')
    if (mutating) {
      if (!isSameOriginRequest(req)) {
        sendJson(res, 403, { error: 'Cross-site request blocked.' })
        return true
      }
      const retryAfter = checkRateLimit(req, 'write')
      if (retryAfter) {
        sendJson(res, 429, { error: 'Too many requests. Slow down and try again.' }, { 'Retry-After': String(retryAfter) })
        return true
      }
      await recordAuditAttempt({
        method: req.method ?? '',
        path: url.pathname,
        user: getProxyUser(req),
        ip: getClientIp(req),
        requestId: requestIdOf(res),
      })
    }

    if (isReadMethod(req.method) && !id) {
      const params = url.searchParams
      const paged = ['limit', 'cursor', 'q', 'sort', 'order', 'tag', 'latest'].some((name) => params.has(name))
      if (paged) {
        const project = currentLibraryProject()
        const tag = params.get('tag')
        const page = isLibraryVisible()
          ? await listCollectionsPage({
              q: params.get('q') ?? undefined,
              sort: (params.get('sort') as ListSort | null) ?? undefined,
              order: (params.get('order') as 'asc' | 'desc' | null) ?? undefined,
              limit: params.has('limit') ? Number(params.get('limit')) : undefined,
              cursor: params.get('cursor'),
              onlyIds: project && tag ? recordIdsWithTag(project, tag.trim().toLowerCase()) : undefined,
              excludeIds: project && params.get('latest') === 'true' ? supersededRecordIds(project) : undefined,
            })
          : { items: [], nextCursor: null, total: 0 }
        const extra = project
          ? decorationFor(
              project,
              page.items.map((item) => item.id)
            )
          : new Map()
        sendJson(res, 200, {
          collections: page.items.map((item) => ({ ...item, ...(extra.get(item.id) ?? {}) })),
          nextCursor: page.nextCursor,
          total: page.total,
        })
        return true
      }
      // Compatibility period: the unpaged list still works but is capped and marked as deprecated. Use `limit` and `cursor`.
      const all = isLibraryVisible() ? await listCollections() : []
      const capped = all.length > LEGACY_LIST_CAP
      sendJson(
        res,
        200,
        { collections: capped ? all.slice(0, LEGACY_LIST_CAP) : all, ...(capped ? { truncated: true, total: all.length } : {}) },
        { Deprecation: 'true', Link: '</api/collections?limit=25>; rel="successor-version"' }
      )
      return true
    }

    if (wantsReviews || wantsReviewGate) {
      const project = currentLibraryProject()
      if (!project) {
        sendJson(res, 404, { error: 'Not found' })
        return true
      }
      const recordId = id!.toLowerCase()
      if (isReadMethod(req.method)) {
        sendJson(res, 200, wantsReviewGate ? reviewGateFor(project, recordId) : listReviews(project, recordId))
        return true
      }
      if (req.method !== 'POST' || wantsReviewGate) {
        sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'GET, HEAD, POST' })
        return true
      }
      const actor = requestActor(req)
      if (!actor) throw new ProjectError(403, 'Review decisions need a signed-in reviewer.')
      await authorize(actor, project, 'exception.decide')
      const body = await readJsonBody<{ decision?: unknown; note?: unknown }>(req, 10_000)
      const record = recordReview(project, recordId, body?.decision, actor.id, body?.note)
      await recordAudit({
        action: 'review.decide',
        id: record.id,
        target: `${recordId}:${record.decision}`,
        role: record.snapshotDigest,
        actor: actor.id,
        user: actor.subject,
        ip: getClientIp(req),
      })
      sendJson(res, 201, record)
      return true
    }

    if (wantsTimeline) {
      const project = currentLibraryProject()
      if (!project || !isReadMethod(req.method)) {
        sendJson(res, project ? 405 : 404, { error: project ? 'Method not allowed' : 'Not found' })
        return true
      }
      sendJson(res, 200, { timeline: findingTimeline(project, id!.toLowerCase(), url.searchParams.get('workflowId') ?? '') })
      return true
    }

    if (wantsNotes) {
      const project = currentLibraryProject()
      if (!project) {
        sendJson(res, 404, { error: 'Not found' })
        return true
      }
      const actor = requestActor(req)
      const by = actor?.id ?? getProxyUser(req) ?? 'unknown'
      if (isReadMethod(req.method)) {
        sendJson(res, 200, { notes: listNotes(project, id!.toLowerCase(), url.searchParams.get('workflowId') ?? '') })
        return true
      }
      if (req.method !== 'POST') {
        sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'GET, HEAD, POST' })
        return true
      }
      const body = await readJsonBody<{
        workflowId?: unknown
        remove?: unknown
        kind?: unknown
        text?: unknown
        url?: unknown
        label?: unknown
      }>(req, 20_000)
      if (typeof body?.workflowId !== 'string') throw new ProjectError(400, 'workflowId is required.')
      if (typeof body.remove === 'string') {
        removeNote(project, id!.toLowerCase(), body.workflowId, body.remove, by, !!actor && (await roleIn(actor, project)) === 'admin')
        sendJson(res, 200, { ok: true })
        return true
      }
      sendJson(res, 201, addNote(project, id!.toLowerCase(), body.workflowId, body, by))
      return true
    }

    if (wantsOwner) {
      const project = currentLibraryProject()
      if (!project || req.method !== 'POST') {
        sendJson(res, project ? 405 : 404, { error: project ? 'Method not allowed' : 'Not found' })
        return true
      }
      const body = await readJsonBody<{ workflowId?: unknown; owner?: unknown; dueDate?: unknown; reason?: unknown }>(req, 20_000)
      if (typeof body?.workflowId !== 'string') throw new ProjectError(400, 'workflowId is required.')
      let owner: FindingOwner | null | undefined
      let dueDate: string | null | undefined
      try {
        owner = Object.hasOwn(body, 'owner') ? parseOwner(body.owner) : undefined
        dueDate = Object.hasOwn(body, 'dueDate') ? parseDueDate(body.dueDate) : undefined
      } catch (error) {
        throw new ProjectError(400, error instanceof Error ? error.message : 'Invalid owner or due date.')
      }
      if (owner && !isMember(owner, await membersOf(project))) throw new ProjectError(400, 'The owner must be a member of this project.')
      if (body.reason !== undefined && (typeof body.reason !== 'string' || body.reason.length > 300))
        throw new ProjectError(400, 'reason must be text of at most 300 characters.')
      const actor = requestActor(req)
      const record = assignOccurrence(
        project,
        id!.toLowerCase(),
        body.workflowId,
        { owner, dueDate, reason: body.reason as string | undefined },
        actor?.id ?? getProxyUser(req) ?? 'unknown'
      )
      sendJson(res, 200, { occurrence: record, history: assignmentHistory(project, record.workflowId) })
      return true
    }

    if (wantsStatus) {
      const project = currentLibraryProject()
      if (!project || req.method !== 'POST') {
        sendJson(res, project ? 405 : 404, { error: project ? 'Method not allowed' : 'Not found' })
        return true
      }
      const body = await readJsonBody<{ workflowId?: unknown; status?: unknown; note?: unknown; expectedStatus?: unknown }>(req, 20_000)
      if (typeof body?.workflowId !== 'string') throw new ProjectError(400, 'workflowId is required.')
      const actor = requestActor(req)
      const record = setOccurrenceStatus(
        project,
        id!.toLowerCase(),
        body.workflowId,
        body.status,
        actor?.id ?? getProxyUser(req) ?? 'unknown',
        body.note,
        body.expectedStatus
      )
      sendJson(res, 200, { occurrence: record, history: statusHistory(project, record.workflowId) })
      return true
    }

    if (wantsOccurrences) {
      const project = currentLibraryProject()
      if (!project) {
        sendJson(res, 404, { error: 'Not found' })
        return true
      }
      if (isReadMethod(req.method)) {
        const history = revisionsOfCollection(project, id!.toLowerCase())
        if (!history) sendJson(res, 404, { error: 'Collection not found' })
        else {
          sweepExpired(project)
          const occurrences = listOccurrences(project, history.collectionId)
          const members = await membersOf(project)
          sendJson(res, 200, {
            collectionId: history.collectionId,
            occurrences: occurrences.map((item) => ({
              ...item,
              ownerState: ownerState(item.owner, members),
              overdue: isOverdue(item.dueDate, item.status ?? 'open'),
            })),
            counts: occurrenceCounts(occurrences),
          })
        }
        return true
      }
      if (req.method !== 'POST') {
        sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'GET, HEAD, POST' })
        return true
      }
      const body = await readJsonBody<{ occurrences?: unknown }>(req, 2_000_000)
      sendJson(res, 200, reconcileRevision(project, id!.toLowerCase(), parseSeenOccurrences(body?.occurrences)))
      return true
    }

    if (wantsRepairs) {
      const project = currentLibraryProject()
      if (!project) {
        sendJson(res, 404, { error: 'Not found' })
        return true
      }
      if (req.method !== 'POST') {
        sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'POST' })
        return true
      }
      if (!isUploadAllowed()) {
        sendJson(res, 403, { error: 'Collection storage is disabled in public mode.' })
        return true
      }
      const body = await readJsonBody<{ rawJson?: unknown; fromRevision?: unknown; planDigest?: unknown; name?: unknown }>(
        req,
        getMaxCollectionBytes() * 2 + 1_000_000
      )
      if (typeof body?.rawJson !== 'string' || !body.rawJson) throw new ProjectError(400, 'rawJson is required.')
      if (!Number.isInteger(body.fromRevision))
        throw new ProjectError(400, 'fromRevision is required: the revision number the repair was made from.')
      if (body.planDigest !== undefined && !(typeof body.planDigest === 'string' && /^[0-9a-f]{64}$/.test(body.planDigest)))
        throw new ProjectError(400, 'planDigest must be a sha256 (64 hex characters).')
      const history = revisionsOfCollection(project, id!.toLowerCase())
      if (!history) throw new ProjectError(404, 'Collection not found')
      const latest = history.revisions[history.revisions.length - 1]
      // A repair is only valid against the newest revision: older revisions are never replaced, and a newer one is never overwritten.
      if (body.fromRevision !== latest.seq) {
        sendJson(res, 409, {
          error: `The collection has revision ${latest.seq}; this repair was made from revision ${body.fromRevision}.`,
          latest: latest.seq,
        })
        return true
      }
      const user = getProxyUser(req)
      const importer = requestActor(req)?.subject ?? user ?? 'unknown'
      const meta = await saveCollection(body.rawJson, typeof body.name === 'string' && body.name ? body.name : history.name, undefined, {
        transform: isLibraryRedactionEnabled() ? redactCollection : undefined,
        savedBy: user,
      })
      if (meta.deduplicated) {
        sendJson(res, 409, {
          error: 'The repaired collection is identical to an existing revision, so there is nothing new to save.',
          revision: meta.id,
        })
        return true
      }
      const revision = recordRevision(
        project,
        meta,
        repairProvenance(importer, latest.seq, body.planDigest as string | undefined),
        history.collectionId
      )
      await recordAudit({
        action: 'save',
        id: meta.id,
        name: meta.name,
        user,
        ip: getClientIp(req),
        requestId: requestIdOf(res),
        redactedCount: meta.redactedCount,
      })
      sendJson(res, 201, { id: meta.id, collectionId: revision.collectionId, revision: revision.seq, repairedFrom: latest.seq })
      return true
    }

    if (wantsRevisions) {
      const project = currentLibraryProject()
      const history = project && isReadMethod(req.method) ? revisionsOfCollection(project, id!.toLowerCase()) : null
      sendJson(
        res,
        history ? 200 : isReadMethod(req.method) ? 404 : 405,
        history ?? { error: isReadMethod(req.method) ? 'No revision history for this collection.' : 'Method not allowed' }
      )
      return true
    }

    if (wantsTags) {
      const project = currentLibraryProject()
      if (req.method !== 'PUT' || !project) {
        sendJson(res, project ? 405 : 404, { error: project ? 'Method not allowed' : 'Not found' })
        return true
      }
      const body = await readJsonBody<{ tags?: unknown }>(req, 10_000)
      const outcome = setTags(project, id!.toLowerCase(), parseTags(body?.tags), expectedVersion(req))
      sendGuarded(res, outcome)
      return true
    }

    if (req.method === 'PATCH' && id) {
      const project = currentLibraryProject()
      const patch = await readJsonBody<{ name?: unknown }>(req, 10_000)
      if (!project) {
        sendJson(res, 404, { error: 'Collection not found' })
        return true
      }
      sendGuarded(res, renameLogicalCollection(project, id.toLowerCase(), sanitizeCollectionName(patch?.name), expectedVersion(req)))
      return true
    }

    if (isReadMethod(req.method) && id) {
      const collection = isLibraryVisible() ? await getCollection(id) : null
      if (!collection) {
        sendJson(res, 404, { error: 'Collection not found' })
        return true
      }
      await recordAudit({
        action: 'open',
        id: collection.id,
        name: collection.name,
        user: getProxyUser(req),
        ip: getClientIp(req),
        requestId: requestIdOf(res),
      })
      const project = currentLibraryProject()
      const revision = project ? revisionOf(project, collection.id) : null
      const state = project ? collectionState(project, collection.id) : null
      sendJson(
        res,
        200,
        revision ? { ...collection, revision, ...(state ? { version: state.version, tags: state.tags } : {}) } : collection,
        state ? { ETag: etag(state.version) } : {}
      )
      return true
    }

    if (req.method === 'POST' && !id) {
      if (!isUploadAllowed()) {
        sendJson(res, 403, { error: 'Collection storage is disabled in public mode.' })
        return true
      }

      // rawJson is a JSON string inside JSON, so escaping can roughly double its size on the wire.
      const body = await readJsonBody<SaveBody>(req, getMaxCollectionBytes() * 2 + 1_000_000)
      if (!body || typeof body !== 'object' || typeof body.rawJson !== 'string' || !body.rawJson) {
        sendJson(res, 400, { error: 'rawJson is required.' })
        return true
      }

      const user = getProxyUser(req)
      const project = currentLibraryProject()
      const importer = requestActor(req)?.subject ?? user ?? 'unknown'
      const provenance = project ? parseProvenance(body as { source?: unknown; environments?: unknown }, importer) : null
      const collectionId =
        typeof (body as { collectionId?: unknown }).collectionId === 'string'
          ? ((body as { collectionId: string }).collectionId as string)
          : undefined
      const meta = await saveCollection(body.rawJson, typeof body.name === 'string' ? body.name : '', undefined, {
        transform: isLibraryRedactionEnabled() ? redactCollection : undefined,
        savedBy: user,
      })
      if (project && provenance) {
        const revision = recordRevision(project, meta, provenance, collectionId)
        Object.assign(meta, { revision: revision.seq, collectionId: revision.collectionId })
      }
      await recordAudit({
        action: 'save',
        id: meta.id,
        name: meta.name,
        user,
        ip: getClientIp(req),
        requestId: requestIdOf(res),
        redactedCount: meta.redactedCount,
        deduplicated: meta.deduplicated,
      })
      sendJson(res, meta.deduplicated ? 200 : 201, meta)
      return true
    }

    if (req.method === 'DELETE' && id) {
      if (!isUploadAllowed()) {
        sendJson(res, 403, { error: 'Collection removal is disabled in public mode.' })
        return true
      }
      if (!isLibraryDeleteAllowed()) {
        sendJson(res, 403, { error: 'Collection removal is disabled by the operator.' })
        return true
      }
      const name = (await listCollections()).find((item) => item.id.toLowerCase() === id!.toLowerCase())?.name
      const removed = await deleteCollection(id)
      if (removed && currentLibraryProject()) forgetRevision(currentLibraryProject() as string, id.toLowerCase())
      if (removed)
        await recordAudit({
          action: 'delete',
          id: id.toLowerCase(),
          name,
          user: getProxyUser(req),
          ip: getClientIp(req),
          requestId: requestIdOf(res),
        })
      sendJson(res, removed ? 200 : 404, { ok: removed })
      return true
    }

    sendJson(res, 405, { error: 'Method not allowed' }, { Allow: id ? 'GET, HEAD, PATCH, DELETE' : 'GET, HEAD, POST' })
    return true
  } catch (error) {
    sendError(res, error)
    return true
  }
}
