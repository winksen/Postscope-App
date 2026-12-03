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

async function json<T>(res: Response): Promise<T> {
  if (res.status === 401 && signInRequired.url) throw new SignInRequiredError(signInRequired.url)
  const body = (await res.json().catch(() => ({}))) as T & { error?: string }
  if (!res.ok) throw new Error(body.error ?? res.statusText)
  return body
}

const send = (path: string, method: string, body?: unknown) =>
  request(path, {
    method,
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })

export async function listProjects(): Promise<TeamProject[]> {
  return (await json<{ projects: TeamProject[] }>(await request('/api/projects'))).projects
}

export async function listMembers(projectId: string): Promise<TeamMember[]> {
  return (await json<{ members: TeamMember[] }>(await request(`/api/projects/${encodeURIComponent(projectId)}/members`))).members
}

export async function setMember(projectId: string, who: { subject?: string; group?: string }, role: ProjectRole): Promise<void> {
  await json(await send(`/api/projects/${encodeURIComponent(projectId)}/members`, 'PUT', { ...who, role }))
}

export async function removeMember(projectId: string, who: { subject?: string; group?: string }): Promise<void> {
  const query = who.group ? `group=${encodeURIComponent(who.group)}` : `subject=${encodeURIComponent(who.subject ?? '')}`
  await json(await send(`/api/projects/${encodeURIComponent(projectId)}/members?${query}`, 'DELETE'))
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

export async function saveTags(id: string, tags: string[]): Promise<void> {
  await json(await send(`/api/collections/${encodeURIComponent(id)}/tags`, 'PUT', { tags }))
}
