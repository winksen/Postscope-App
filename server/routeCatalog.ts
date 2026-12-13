import type { Action } from './permissions'

/**
 * Every API route and the policy decision it is under. `tests/authorizationMatrix.test.ts` fails when the server handles
 * a path that is not listed here, and calls each project route as an outsider and as each role that lacks its action.
 */
export type Access = Action | 'public' | 'signed-in' | 'org-admin' | 'first-run' | 'service-token' | 'metrics-token'
export type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'

export interface Route {
  method: Method
  path: string
  access: Access
}

const route = (path: string, methods: Partial<Record<Method, Access>>): Route[] =>
  (Object.entries(methods) as [Method, Access][]).map(([method, access]) => ({ method, path, access }))

const project = (path: string, methods: Partial<Record<Method, Access>>) => route(`/api/projects/:project/${path}`, methods)
const library = (path: string, methods: Partial<Record<Method, Access>>) => route(`/api/collections${path}`, methods)

/** Changes with the project routing pattern, so a new path cannot be added without looking at this list. */
export const PROJECT_PATTERN_DIGEST = '1e86d7494e8c5963'

export const ROUTES: readonly Route[] = [
  ...route('/api/health', { GET: 'public' }),
  ...route('/api/ready', { GET: 'public' }),
  ...route('/api/config', { GET: 'public' }),
  ...route('/api/metrics', { GET: 'metrics-token' }),
  ...route('/api/me', { GET: 'signed-in' }),
  ...route('/api/portfolio', { GET: 'signed-in' }),
  ...route('/api/bootstrap', { GET: 'signed-in', POST: 'first-run' }),
  ...route('/api/ingest/self', { GET: 'service-token' }),
  ...route('/api/ingest/scans', { POST: 'service-token' }),
  ...route('/api/ingest/validate', { POST: 'service-token' }),

  ...route('/api/projects', { GET: 'signed-in', POST: 'org-admin' }),
  ...route('/api/projects/:project', { GET: 'project.read' }),
  ...project('members', { GET: 'membership.read', PUT: 'membership.write', DELETE: 'membership.write' }),
  ...project('policy', { GET: 'policy.read', PUT: 'policy.write' }),
  ...project('policy/drafts', { GET: 'policy.read', POST: 'collection.upload' }),
  ...project('policy/drafts/decision', { POST: 'exception.decide' }),
  ...project('policy/rollback', { POST: 'policy.write' }),
  ...project('ownership', { GET: 'policy.read', PUT: 'policy.write' }),
  ...project('ownership/preview', { POST: 'policy.read' }),
  ...project('ownership/apply', { POST: 'policy.write' }),
  ...project('retention', { GET: 'policy.read', PUT: 'policy.write' }),
  ...project('retention/preview', { POST: 'policy.write' }),
  ...project('retention/apply', { POST: 'policy.write' }),
  ...project('export', { GET: 'membership.write' }),
  ...project('deletion', { GET: 'membership.write', POST: 'membership.write', DELETE: 'membership.write' }),
  ...project('deletion/purge', { POST: 'membership.write' }),
  ...project('assigned', { GET: 'collection.list' }),
  ...project('inbox', { GET: 'collection.list' }),
  ...project('views', { GET: 'collection.list', POST: 'collection.list', DELETE: 'collection.list' }),
  ...project('bulk', { POST: 'collection.upload' }),
  ...project('notifications', { GET: 'collection.list' }),
  ...project('evidence', { GET: 'collection.list' }),
  ...project('team-report', { GET: 'collection.list' }),
  ...project('rotation', { GET: 'collection.list', POST: 'collection.upload' }),
  ...project('service-tokens', { GET: 'membership.read', POST: 'membership.write', DELETE: 'membership.write' }),
  ...project('ci-scans', { GET: 'collection.list' }),
  ...project('trends', { GET: 'collection.list' }),
  ...project('ingest-trust', { GET: 'membership.read', PUT: 'membership.write' }),
  ...project('notification-preferences', { GET: 'project.read', PUT: 'project.read' }),
  ...project('notification-feed', { POST: 'project.read' }),
  ...project('notification-digest', { POST: 'project.read' }),
  ...project('notification-webhooks', { GET: 'membership.read', PUT: 'membership.write' }),
  ...project('issues', { GET: 'policy.write' }),
  ...project('issues/preview', { POST: 'policy.write' }),
  ...project('issues/publish', { POST: 'policy.write' }),
  ...project('integrations', { GET: 'membership.read' }),
  ...project('integrations/:destination', { PUT: 'membership.write', DELETE: 'membership.write' }),
  ...project('integrations/:destination/test', { POST: 'membership.write' }),
  ...project('integrations/:destination/pause', { POST: 'membership.write' }),
  ...project('integrations/:destination/resume', { POST: 'membership.write' }),
  ...project('integrations/:destination/rotate', { POST: 'membership.write' }),
  ...project('integrations/:destination/replay', { POST: 'membership.write' }),
  ...project('review-link/:record', { GET: 'collection.read' }),
  ...project('baseline', { GET: 'collection.list', POST: 'collection.upload' }),
  ...project('baseline/decision', { POST: 'exception.decide' }),
  ...project('exceptions', { GET: 'collection.list', POST: 'collection.upload', DELETE: 'collection.upload' }),
  ...project('exceptions/decision', { POST: 'exception.decide' }),

  // Library routes name the project in `?project=`.
  ...library('', { GET: 'collection.list', POST: 'collection.upload' }),
  ...library('/:record', { GET: 'collection.read', PATCH: 'collection.upload', DELETE: 'collection.delete' }),
  ...library('/:record/revisions', { GET: 'collection.read' }),
  ...library('/:record/tags', { PUT: 'collection.upload' }),
  ...library('/:record/repairs', { POST: 'collection.upload' }),
  ...library('/:record/reviews', { GET: 'collection.read', POST: 'exception.decide' }),
  ...library('/:record/reviews/gate', { GET: 'collection.read' }),
  ...library('/:record/occurrences', { GET: 'collection.read', POST: 'collection.upload' }),
  ...library('/:record/occurrences/status', { POST: 'collection.upload' }),
  ...library('/:record/occurrences/owner', { POST: 'collection.upload' }),
  ...library('/:record/occurrences/notes', { GET: 'collection.read', POST: 'collection.upload', DELETE: 'collection.upload' }),
  ...library('/:record/occurrences/timeline', { GET: 'collection.read' }),
]
