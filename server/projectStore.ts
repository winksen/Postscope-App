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
  /** The actor this membership was made for, or '' when it maps an identity provider group or a subject not yet seen. */
  actorId: string
  /** Lower-case subject (email) the membership maps to; matched against the signed-in subject. */
  subject: string
  /** Set when the membership maps an identity provider group instead of one person. */
  group?: string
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
  if (name.length < 2 || name.length > 80 || [...name].some((char) => (char.codePointAt(0) as number) < 32 || char === '\u007f'))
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
      subject: actor.subject.trim().toLowerCase(),
      role: 'admin',
      addedAt: now,
      addedBy: actor.id,
    })
    return project
  })
}

const RANK: Record<ProjectRole, number> = { viewer: 0, contributor: 1, reviewer: 2, admin: 3 }

/** Whether a membership applies to this actor: by id, by subject, or by one of the actor's groups. */
export function membershipApplies(member: Membership, actor: Actor): boolean {
  if (member.group) return actor.groups.includes(member.group)
  if (member.actorId && member.actorId === actor.id) return true
  return member.subject !== '' && member.subject === actor.subject.trim().toLowerCase()
}

function strongest(state: TeamState, projectId: string, actor: Actor): ProjectRole | null {
  let best: ProjectRole | null = null
  for (const member of state.memberships)
    if (member.projectId === projectId && membershipApplies(member, actor) && (best === null || RANK[member.role] > RANK[best]))
      best = member.role
  return best
}

export async function roleIn(actor: Actor, projectId: string): Promise<ProjectRole | null> {
  return strongest(await load(), projectId, actor)
}

/** Projects the actor belongs to, with their role. Organization administrators see every project (role `null`). */
export async function projectsFor(actor: Actor): Promise<{ project: Project; role: ProjectRole | null }[]> {
  const state = await load()
  const admin = await isOrgAdmin(actor)
  const result: { project: Project; role: ProjectRole | null }[] = []
  for (const project of state.projects) {
    const role = strongest(state, project.id, actor)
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

export type Principal = { type: 'user'; subject: string; actorId?: string } | { type: 'group'; group: string }

const samePrincipal = (m: Membership, p: Principal) =>
  p.type === 'group'
    ? m.group === p.group
    : !m.group && (m.subject === p.subject.trim().toLowerCase() || (!!p.actorId && m.actorId === p.actorId))

function adminCount(state: TeamState, projectId: string, except?: Membership): number {
  return state.memberships.filter((m) => m.projectId === projectId && m.role === 'admin' && m !== except).length
}

/** Adds a member or changes the role. The last administrator of a project cannot be demoted. */
export function setMembership(projectId: string, principal: Principal, role: ProjectRole, addedBy: string): Promise<void> {
  if (!PROJECT_ROLES.includes(role)) throw new ProjectError(400, 'Unknown role.')
  const label = principal.type === 'group' ? principal.group.trim() : principal.subject.trim()
  if (!label || label.length > 200) throw new ProjectError(400, 'A member needs a subject or a group.')
  return mutate((state) => {
    if (!state.projects.some((project) => project.id === projectId)) throw new ProjectError(404, 'Project not found')
    const existing = state.memberships.find((m) => m.projectId === projectId && samePrincipal(m, principal))
    if (existing) {
      if (existing.role === 'admin' && role !== 'admin' && adminCount(state, projectId, existing) === 0)
        throw new ProjectError(409, 'A project needs at least one administrator.')
      existing.role = role
      return
    }
    state.memberships.push({
      projectId,
      actorId: principal.type === 'user' ? (principal.actorId ?? '') : '',
      subject: principal.type === 'user' ? principal.subject.trim().toLowerCase() : '',
      ...(principal.type === 'group' ? { group: principal.group.trim() } : {}),
      role,
      addedAt: Date.now(),
      addedBy,
    })
  })
}

/** Removes a member. Refuses to remove the last administrator of the project. */
export function removeMembership(projectId: string, principal: Principal): Promise<boolean> {
  return mutate((state) => {
    if (!state.projects.some((project) => project.id === projectId)) throw new ProjectError(404, 'Project not found')
    const index = state.memberships.findIndex((m) => m.projectId === projectId && samePrincipal(m, principal))
    if (index === -1) return false
    const member = state.memberships[index]
    if (member.role === 'admin' && adminCount(state, projectId, member) === 0)
      throw new ProjectError(409, 'A project needs at least one administrator.')
    state.memberships.splice(index, 1)
    return true
  })
}
