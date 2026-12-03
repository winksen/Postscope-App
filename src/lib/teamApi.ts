import { request, signInRequired } from './collectionLibrary'

export type ProjectRole = 'viewer' | 'contributor' | 'reviewer' | 'admin'
export const PROJECT_ROLES: ProjectRole[] = ['viewer', 'contributor', 'reviewer', 'admin']

export interface TeamProject {
  id: string
  name: string
  role: ProjectRole | null
}

export interface TeamMember {
  subject?: string
  group?: string
  role: ProjectRole
}

export class SignInRequiredError extends Error {
  constructor(readonly loginUrl: string) {
    super('Sign in to use team projects.')
  }
}

/** Someone else changed the same data first. `current` is what is stored now, so the person can reload and retry on purpose. */
export class ConflictError extends Error {
  constructor(
    message: string,
    readonly current: { name?: string; tags?: string[]; version?: number; token?: string }
  ) {
    super(message)
  }
}

async function json<T>(res: Response): Promise<T> {
  if (res.status === 401 && signInRequired.url) throw new SignInRequiredError(signInRequired.url)
  const body = (await res.json().catch(() => ({}))) as T & { error?: string; code?: string; current?: ConflictError['current'] }
  if (res.status === 409 && body.code === 'conflict')
    throw new ConflictError(body.error ?? 'Someone else changed this first.', body.current ?? {})
  if (!res.ok) throw new Error(body.error ?? res.statusText)
  return body
}

const send = (path: string, method: string, body?: unknown, revision?: string | number) =>
  request(path, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(revision === undefined ? {} : { 'If-Match': String(revision) }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })

export async function listProjects(): Promise<TeamProject[]> {
  return (await json<{ projects: TeamProject[] }>(await request('/api/projects'))).projects
}

/** The members and the revision token to send back with the next change. */
export async function listMembers(projectId: string): Promise<{ members: TeamMember[]; token: string }> {
  return json(await request(`/api/projects/${encodeURIComponent(projectId)}/members`))
}

export async function setMember(
  projectId: string,
  who: { subject?: string; group?: string },
  role: ProjectRole,
  token?: string
): Promise<void> {
  await json(await send(`/api/projects/${encodeURIComponent(projectId)}/members`, 'PUT', { ...who, role }, token))
}

export async function removeMember(projectId: string, who: { subject?: string; group?: string }, token?: string): Promise<void> {
  const query = who.group ? `group=${encodeURIComponent(who.group)}` : `subject=${encodeURIComponent(who.subject ?? '')}`
  await json(await send(`/api/projects/${encodeURIComponent(projectId)}/members?${query}`, 'DELETE', undefined, token))
}

export interface LibraryItem {
  id: string
  name: string
  sizeBytes: number
  savedAt: number
  requestCount: number
  collectionId?: string
  revision?: number
  revisions?: number
  tags?: string[]
  importedBy?: string
  /** Revision token of the name and tags. */
  version?: number
}

export interface LibraryPage {
  collections: LibraryItem[]
  nextCursor: string | null
  total: number
}

export interface RevisionSummary {
  id: string
  seq: number
  savedAt: number
  importedBy: string
  source: { kind: string; path?: string; revision?: string }
  engineVersion: string
  environments: { name: string; digest: string }[]
}

export async function listLibrary(query: {
  q?: string
  tag?: string
  sort?: string
  order?: string
  cursor?: string | null
  limit?: number
  latest?: boolean
}): Promise<LibraryPage> {
  const params = new URLSearchParams()
  params.set('limit', String(query.limit ?? 25))
  for (const key of ['q', 'tag', 'sort', 'order', 'cursor'] as const) if (query[key]) params.set(key, String(query[key]))
  if (query.latest) params.set('latest', 'true')
  return json<LibraryPage>(await request(`/api/collections?${params}`))
}

export async function listRevisions(id: string): Promise<{ name: string; revisions: RevisionSummary[] }> {
  return json(await request(`/api/collections/${encodeURIComponent(id)}/revisions`))
}

export async function saveTags(id: string, tags: string[], version?: number): Promise<void> {
  await json(await send(`/api/collections/${encodeURIComponent(id)}/tags`, 'PUT', { tags }, version))
}
