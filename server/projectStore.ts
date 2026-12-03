import { createHash } from 'node:crypto'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { openMetadataStore, type MetadataStore, type Tx } from './metadataStore'
import type { Actor } from './identity'
import { getDataDir, getTeamAdminSubjects } from './runtimeConfig'

/**
 * Projects and explicit membership. A project is private to its members: access is never inferred from a collection
 * name or a caller supplied header. Organization administrators (configured subjects, or the one actor that claimed
 * the first-admin setup) create projects; whoever creates one becomes its project administrator.
 *
 * The records live in the versioned SQLite metadata store (`DATA_DIR/team/postscope.db`, see metadataStore.ts); a
 * `projects.json` from earlier releases is imported once and kept as `projects.json.migrated`.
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

export const CONFLICT_MESSAGE = 'Someone else changed this first. Reload to see their change, then apply yours again.'

/** A write based on an out of date revision token. `current` is the token the caller should reload to. */
export class ConflictError extends ProjectError {
  constructor(readonly current: string) {
    super(409, CONFLICT_MESSAGE)
    this.name = 'ConflictError'
  }
}

/** Revision token of a project's member list: it changes whenever anyone is added, removed or given another role. */
export function membersToken(members: Membership[]): string {
  const rows = members
    .map((m) => [m.group ? `group:${m.group}` : `user:${m.subject || m.actorId}`, m.role])
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
  return createHash('sha256').update(JSON.stringify(rows)).digest('hex').slice(0, 16)
}

const emptyState = (): TeamState => ({ orgAdmins: [], bootstrapClaimedAt: null, projects: [], memberships: [] })

let store: MetadataStore | null = null
let cache: TeamState | null = null
let queue: Promise<unknown> = Promise.resolve()

const databaseFile = () => path.join(getDataDir(), 'team', 'postscope.db')
const legacyFile = () => path.join(getDataDir(), 'team', 'projects.json')

/** The shared metadata database (opened on first use). Revisions and policy records live next to the team state. */
export function metadataDatabase(): MetadataStore {
  return openStore()
}

/** For tests and shutdown: close the database and forget the cached state. */
export function resetProjectStore(): void {
  store?.close()
  store = null
  cache = null
  queue = Promise.resolve()
}

function readState(tx: Tx): TeamState {
  const bootstrap = tx.get<{ value: string }>("SELECT value FROM meta WHERE key = 'bootstrap_claimed_at'")
  return {
    orgAdmins: tx.all<{ actor_id: string; subject: string; claimed_at: number }>('SELECT * FROM org_admins').map((row) => ({
      actorId: row.actor_id,
      subject: row.subject,
      claimedAt: row.claimed_at,
    })),
    bootstrapClaimedAt: bootstrap ? Number(bootstrap.value) : null,
    projects: tx
      .all<{ id: string; name: string; created_at: number; created_by: string }>('SELECT * FROM projects ORDER BY created_at, id')
      .map((row) => ({
        id: row.id,
        name: row.name,
        createdAt: row.created_at,
        createdBy: row.created_by,
      })),
    memberships: tx
      .all<{
        project_id: string
        actor_id: string
        subject: string
        grp: string | null
        role: ProjectRole
        added_at: number
        added_by: string
      }>('SELECT * FROM memberships ORDER BY id')
      .map((row) => ({
        projectId: row.project_id,
        actorId: row.actor_id,
        subject: row.subject,
        ...(row.grp ? { group: row.grp } : {}),
        role: row.role,
        addedAt: row.added_at,
        addedBy: row.added_by,
      })),
  }
}

function writeState(tx: Tx, state: TeamState): void {
  tx.run('DELETE FROM memberships')
  tx.run('DELETE FROM org_admins')
  tx.run("DELETE FROM meta WHERE key = 'bootstrap_claimed_at'")
  for (const admin of state.orgAdmins)
    tx.run('INSERT INTO org_admins (actor_id, subject, claimed_at) VALUES (?, ?, ?)', admin.actorId, admin.subject, admin.claimedAt)
  if (state.bootstrapClaimedAt !== null)
    tx.run("INSERT INTO meta (key, value) VALUES ('bootstrap_claimed_at', ?)", String(state.bootstrapClaimedAt))
  for (const project of state.projects) {
    tx.run(
      'INSERT INTO projects (id, name, created_at, created_by) SELECT ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM projects WHERE id = ?)',
      project.id,
      project.name,
      project.createdAt,
      project.createdBy,
      project.id
    )
    tx.run('UPDATE projects SET name = ? WHERE id = ?', project.name, project.id)
  }
  for (const member of state.memberships)
    tx.run(
      'INSERT INTO memberships (project_id, actor_id, subject, grp, role, added_at, added_by) VALUES (?, ?, ?, ?, ?, ?, ?)',
      member.projectId,
      member.actorId,
      member.subject,
      member.group ?? null,
      member.role,
      member.addedAt,
      member.addedBy
    )
}

/** Opens the database and, once, imports the JSON file written by V0.3.18 to V0.3.23 (kept as `.migrated`). */
function openStore(): MetadataStore {
  if (store) return store
  const opened = openMetadataStore(databaseFile())
  const legacy = legacyFile()
  if (fs.existsSync(legacy)) {
    const parsed = JSON.parse(fs.readFileSync(legacy, 'utf8')) as Partial<TeamState>
    opened.transaction((tx) => {
      if (tx.get('SELECT 1 AS present FROM projects LIMIT 1') || tx.get('SELECT 1 AS present FROM org_admins LIMIT 1')) return
      writeState(tx, { ...emptyState(), ...parsed })
    })
    fs.renameSync(legacy, `${legacy}.migrated`)
  }
  store = opened
  return opened
}

async function load(): Promise<TeamState> {
  if (!cache) cache = openStore().transaction(readState)
  return cache
}

/** Runs a change after the previous ones, in one transaction; a failure leaves the stored and the cached state as they were. */
function mutate<T>(change: (state: TeamState) => T): Promise<T> {
  const run = queue.then(async () => {
    const current = await load()
    const draft = structuredClone(current)
    const result = change(draft)
    if (JSON.stringify(draft) !== JSON.stringify(current)) {
      openStore().transaction((tx) => writeState(tx, draft))
      cache = draft
    }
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

function checkToken(state: TeamState, projectId: string, expected: string | undefined): void {
  if (expected === undefined) return
  const current = membersToken(state.memberships.filter((m) => m.projectId === projectId))
  if (current !== expected) throw new ConflictError(current)
}

/** Adds a member or changes the role. The last administrator of a project cannot be demoted. */
export function setMembership(
  projectId: string,
  principal: Principal,
  role: ProjectRole,
  addedBy: string,
  expectedToken?: string
): Promise<void> {
  if (!PROJECT_ROLES.includes(role)) throw new ProjectError(400, 'Unknown role.')
  const label = principal.type === 'group' ? principal.group.trim() : principal.subject.trim()
  if (!label || label.length > 200) throw new ProjectError(400, 'A member needs a subject or a group.')
  return mutate((state) => {
    if (!state.projects.some((project) => project.id === projectId)) throw new ProjectError(404, 'Project not found')
    checkToken(state, projectId, expectedToken)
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
export function removeMembership(projectId: string, principal: Principal, expectedToken?: string): Promise<boolean> {
  return mutate((state) => {
    if (!state.projects.some((project) => project.id === projectId)) throw new ProjectError(404, 'Project not found')
    checkToken(state, projectId, expectedToken)
    const index = state.memberships.findIndex((m) => m.projectId === projectId && samePrincipal(m, principal))
    if (index === -1) return false
    const member = state.memberships[index]
    if (member.role === 'admin' && adminCount(state, projectId, member) === 0)
      throw new ProjectError(409, 'A project needs at least one administrator.')
    state.memberships.splice(index, 1)
    return true
  })
}

/** Finds a project by name or creates it (migrations and setup scripts). Returns whether it was created. */
export async function ensureProject(name: string, createdBy: string): Promise<{ project: Project; created: boolean }> {
  const trimmed = name.trim().replace(/\s+/g, ' ')
  const existing = (await load()).projects.find((project) => project.name.toLowerCase() === trimmed.toLowerCase())
  if (existing) return { project: existing, created: false }
  return mutate((state) => {
    const project: Project = { id: `prj_${randomBytes(8).toString('hex')}`, name: trimmed, createdAt: Date.now(), createdBy }
    state.projects.push(project)
    return { project, created: true }
  })
}
