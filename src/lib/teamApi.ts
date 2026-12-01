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
