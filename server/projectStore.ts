import { randomBytes } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import type { Actor } from './identity'
import { getDataDir, getTeamAdminSubjects } from './runtimeConfig'

/**
 * Projects and explicit membership. A project is private to its members: access is never inferred from a collection
 * name or a caller supplied header. Organization administrators (configured subjects, or the one actor that claimed
 * the first-admin setup) create projects; whoever creates one becomes its project administrator.
 *
 * The state is one JSON file under `DATA_DIR/team`, written through a temporary file and renamed. V0.3.24 moves it
 * into the versioned storage schema; the shape here (ids, roles, timestamps) is what that migration reads.
 */
export const PROJECT_ROLES = ['viewer', 'contributor', 'reviewer', 'admin'] as const
export type ProjectRole = (typeof PROJECT_ROLES)[number]

export interface Project {
  id: string
  name: string
  createdAt: number
  createdBy: string
}

export interface Membership {
  projectId: string
  actorId: string
  subject: string
  role: ProjectRole
  addedAt: number
  addedBy: string
}

interface TeamState {
  version: 1
  orgAdmins: { actorId: string; subject: string; claimedAt: number }[]
  bootstrapClaimedAt: number | null
  projects: Project[]
  memberships: Membership[]
}

export class ProjectError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message)
    this.name = 'ProjectError'
  }
}

const emptyState = (): TeamState => ({ version: 1, orgAdmins: [], bootstrapClaimedAt: null, projects: [], memberships: [] })

let cache: TeamState | null = null
let queue: Promise<unknown> = Promise.resolve()

const stateFile = () => path.join(getDataDir(), 'team', 'projects.json')

export function resetProjectStore(): void {
  cache = null
  queue = Promise.resolve()
}

async function load(): Promise<TeamState> {
  if (cache) return cache
  try {
    const parsed = JSON.parse(await fs.readFile(stateFile(), 'utf8')) as TeamState
    cache = parsed.version === 1 ? parsed : emptyState()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    cache = emptyState()
  }
  return cache
}

async function persist(state: TeamState): Promise<void> {
  const file = stateFile()
  await fs.mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  await fs.writeFile(tmp, JSON.stringify(state, null, 2), { mode: 0o600 })
  await fs.rename(tmp, file)
}

/** Runs a change after the previous ones, so two requests never interleave their read-modify-write. */
function mutate<T>(change: (state: TeamState) => T): Promise<T> {
  const run = queue.then(async () => {
    const state = await load()
    const before = JSON.stringify(state)
    const result = change(state)
    if (JSON.stringify(state) !== before) await persist(state)
    return result
  })
  queue = run.catch(() => undefined)
  return run
}

export async function isOrgAdmin(actor: Actor): Promise<boolean> {
  if (getTeamAdminSubjects().includes(actor.subject.trim().toLowerCase())) return true
  return (await load()).orgAdmins.some((admin) => admin.actorId === actor.id)
}

export async function bootstrapStatus(): Promise<{ claimed: boolean; configuredAdmins: boolean }> {
  const state = await load()
  return { claimed: state.bootstrapClaimedAt !== null, configuredAdmins: getTeamAdminSubjects().length > 0 }
}

/** First-admin setup: succeeds once. After that (or when admins are configured) nobody can claim it again. */
export function claimBootstrap(actor: Actor): Promise<void> {
  return mutate((state) => {
    if (getTeamAdminSubjects().length > 0) throw new ProjectError(404, 'Not found')
    if (state.bootstrapClaimedAt !== null || state.orgAdmins.length > 0)
      throw new ProjectError(409, 'The first administrator was already set up.')
    const now = Date.now()
    state.bootstrapClaimedAt = now
    state.orgAdmins.push({ actorId: actor.id, subject: actor.subject, claimedAt: now })
  })
}

export function createProject(actor: Actor, rawName: unknown): Promise<Project> {
  const name = typeof rawName === 'string' ? rawName.trim().replace(/\s+/g, ' ') : ''
  if (name.length < 2 || name.length > 80 || /[\u0000-\u001f\u007f]/.test(name))
    throw new ProjectError(400, 'A project name has 2 to 80 characters.')
  return mutate((state) => {
    if (state.projects.some((project) => project.name.toLowerCase() === name.toLowerCase()))
      throw new ProjectError(409, 'A project with this name already exists.')
    const now = Date.now()
    const project: Project = { id: `prj_${randomBytes(8).toString('hex')}`, name, createdAt: now, createdBy: actor.id }
    state.projects.push(project)
    state.memberships.push({
      projectId: project.id,
      actorId: actor.id,
      subject: actor.subject,
      role: 'admin',
      addedAt: now,
      addedBy: actor.id,
    })
    return project
  })
}

export async function roleIn(actor: Actor, projectId: string): Promise<ProjectRole | null> {
  const state = await load()
  return state.memberships.find((member) => member.projectId === projectId && member.actorId === actor.id)?.role ?? null
}

/** Projects the actor belongs to, with their role. Organization administrators see every project (role `null`). */
export async function projectsFor(actor: Actor): Promise<{ project: Project; role: ProjectRole | null }[]> {
  const state = await load()
  const admin = await isOrgAdmin(actor)
  const result: { project: Project; role: ProjectRole | null }[] = []
  for (const project of state.projects) {
    const role = state.memberships.find((member) => member.projectId === project.id && member.actorId === actor.id)?.role ?? null
    if (role || admin) result.push({ project, role })
  }
  return result
}

/** A project the actor may know exists, or null. A non member gets null whether or not the project exists. */
export async function visibleProject(actor: Actor, projectId: string): Promise<{ project: Project; role: ProjectRole | null } | null> {
  return (await projectsFor(actor)).find((entry) => entry.project.id === projectId) ?? null
}

export async function membersOf(projectId: string): Promise<Membership[]> {
  return (await load()).memberships.filter((member) => member.projectId === projectId)
}

export async function loadedProjectCount(): Promise<number> {
  return (await load()).projects.length
}

/** Adds or changes a member. The administration screen (V0.3.21) calls this behind its own authorization. */
export function setMembership(
  projectId: string,
  member: { actorId: string; subject: string },
  role: ProjectRole,
  addedBy: string
): Promise<void> {
  return mutate((state) => {
    if (!state.projects.some((project) => project.id === projectId)) throw new ProjectError(404, 'Project not found')
    const existing = state.memberships.find((m) => m.projectId === projectId && m.actorId === member.actorId)
    if (existing) existing.role = role
    else state.memberships.push({ projectId, actorId: member.actorId, subject: member.subject, role, addedAt: Date.now(), addedBy })
  })
}
