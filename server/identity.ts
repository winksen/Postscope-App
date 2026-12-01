import { createHash } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { isProxyIdentityConfigured, resolveProxyActor } from './security'
import { getTrustedGroupsHeader } from './runtimeConfig'

/**
 * Team identity contract. An `Actor` is who a request acts as. It comes only from a source the deployment trusts
 * (an authenticated reverse proxy today, an OIDC session from V0.3.17) and never from a value the caller chose.
 *
 * - `id` is stable and opaque: the hash of the source and the subject, so logs and records never hold the raw
 *   subject and the same person keeps the same id across sessions.
 * - `subject` is the identity provider's identifier (an email or a subject claim), kept for display and mapping.
 * - `groups` are claims used to map people to project roles (V0.3.21); they are bounded and sanitized here.
 *
 * Offline analysis (browser only, CLI) never creates an actor and never needs one.
 */
export type ActorSource = 'proxy' | 'oidc'

export interface Actor {
  id: string
  source: ActorSource
  subject: string
  groups: string[]
}

export type ActorResolution =
  | { status: 'ok'; actor: Actor }
  /** No identity is expected: this deployment does not use team identity. */
  | { status: 'disabled' }
  | { status: 'untrusted' }
  | { status: 'missing' }
  | { status: 'malformed' }

export const MAX_GROUPS = 50
export const MAX_GROUP_LENGTH = 100

/** `act_` plus 24 hex characters of SHA-256 over the source and the subject, lower-cased so case changes keep the id. */
export function actorId(source: ActorSource, subject: string): string {
  return `act_${createHash('sha256').update(`${source}\0${subject.trim().toLowerCase()}`).digest('hex').slice(0, 24)}`
}

function hasUnsafeCharacter(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0) as number
    if (
      code <= 0x1f ||
      (code >= 0x7f && code <= 0x9f) ||
      (code >= 0x200b && code <= 0x200f) ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069)
    )
      return true
  }
  return false
}

/** Parses a comma separated group claim. Returns null when any entry is unusable, so a mangled claim is not half used. */
export function parseGroupsClaim(value: string | string[] | undefined): string[] | null {
  if (value === undefined) return []
  if (Array.isArray(value)) return null
  const groups: string[] = []
  for (const part of value.split(',')) {
    const group = part.trim()
    if (!group) continue
    if (group.length > MAX_GROUP_LENGTH || hasUnsafeCharacter(group)) return null
    if (!groups.includes(group)) groups.push(group)
  }
  return groups.length > MAX_GROUPS ? null : groups
}

export function createActor(source: ActorSource, subject: string, groups: string[] = []): Actor {
  return { id: actorId(source, subject), source, subject, groups }
}

/** Resolves the actor of a request from the trusted proxy claims. */
export function resolveActor(req: IncomingMessage): ActorResolution {
  const proxy = resolveProxyActor(req)
  if (proxy.status !== 'ok') return { status: proxy.status }
  const header = getTrustedGroupsHeader()
  const groups = header ? parseGroupsClaim(req.headers[header]) : []
  if (groups === null) return { status: 'malformed' }
  return { status: 'ok', actor: createActor('proxy', proxy.user, groups) }
}

const resolved = new WeakMap<IncomingMessage, Actor>()

/** Remembers the actor the pipeline resolved for this request, so handlers never read identity headers themselves. */
export function setRequestActor(req: IncomingMessage, actor: Actor): void {
  resolved.set(req, actor)
}

const sessionOf = new WeakMap<IncomingMessage, SessionRecord>()

export function setRequestSession(req: IncomingMessage, session: SessionRecord): void {
  sessionOf.set(req, session)
}

export function requestSession(req: IncomingMessage): SessionRecord | null {
  return sessionOf.get(req) ?? null
}

export function requestActor(req: IncomingMessage): Actor | null {
  return resolved.get(req) ?? null
}

export function isTeamIdentityConfigured(): boolean {
  return isProxyIdentityConfigured()
}

/**
 * Server side sessions. A session is bound to one actor, ends at an absolute time and after a period without use,
 * and can be revoked for one session or for every session of an actor (membership removal, V0.3.22).
 */
export interface SessionRecord {
  id: string
  actor: Actor
  createdAt: number
  expiresAt: number
  lastSeenAt: number
  /** Values the sign-in flow keeps with the session (the CSRF token, the ID token hint for logout). */
  data: Record<string, string>
}

export interface SessionStoreOptions {
  absoluteMs: number
  idleMs: number
  now?: () => number
  randomId?: () => string
  maxSessions?: number
}

export function createSessionStore(options: SessionStoreOptions) {
  const now = options.now ?? Date.now
  const sessions = new Map<string, SessionRecord>()
  const maxSessions = options.maxSessions ?? 10_000
  const newId =
    options.randomId ?? (() => globalThis.crypto.randomUUID().replace(/-/g, '') + globalThis.crypto.randomUUID().replace(/-/g, ''))

  function alive(record: SessionRecord): boolean {
    const time = now()
    return time < record.expiresAt && time - record.lastSeenAt < options.idleMs
  }

  return {
    create(actor: Actor, data: Record<string, string> = {}): SessionRecord {
      if (sessions.size >= maxSessions) this.sweep()
      if (sessions.size >= maxSessions) throw new Error('Too many active sessions.')
      const time = now()
      const record: SessionRecord = { id: newId(), actor, createdAt: time, expiresAt: time + options.absoluteMs, lastSeenAt: time, data }
      sessions.set(record.id, record)
      return record
    },
    /** Returns the live session and counts the request as use, or null (expired sessions are removed). */
    get(id: string | undefined): SessionRecord | null {
      if (!id) return null
      const record = sessions.get(id)
      if (!record) return null
      if (!alive(record)) {
        sessions.delete(id)
        return null
      }
      record.lastSeenAt = now()
      return record
    },
    revoke(id: string): boolean {
      return sessions.delete(id)
    },
    /** Ends every session of a person, matched by the lower-case subject (removal from a project). */
    revokeSubject(subject: string): number {
      const wanted = subject.trim().toLowerCase()
      let count = 0
      for (const [id, record] of sessions)
        if (record.actor.subject.trim().toLowerCase() === wanted) {
          sessions.delete(id)
          count += 1
        }
      return count
    },
    revokeActor(actorIdValue: string): number {
      let count = 0
      for (const [id, record] of sessions)
        if (record.actor.id === actorIdValue) {
          sessions.delete(id)
          count += 1
        }
      return count
    },
    sweep(): number {
      let count = 0
      for (const [id, record] of sessions)
        if (!alive(record)) {
          sessions.delete(id)
          count += 1
        }
      return count
    },
    size: () => sessions.size,
  }
}
