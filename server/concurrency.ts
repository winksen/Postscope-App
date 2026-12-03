import { createHash } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { CONFLICT_MESSAGE, ProjectError } from './projectStore'

/**
 * Optimistic concurrency for metadata. A reader receives a revision token (an `ETag`); a writer sends it back in
 * `If-Match`. If the data changed in between, the write is refused with 409 and nothing is overwritten, so two people who
 * edit the same thing never silently lose each other's change. A write without a token still works (scripts), but the
 * library UI and the team page always send one.
 */
export function ifMatch(req: IncomingMessage): string | undefined {
  const raw = req.headers['if-match']
  const value = (Array.isArray(raw) ? raw[0] : raw)?.trim()
  if (!value) return undefined
  const token = value.replace(/^W\//, '').replace(/^"(.*)"$/, '$1')
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(token)) throw new ProjectError(400, 'If-Match must be the revision token you were given.')
  return token
}

export const etag = (token: string | number): string => `"${token}"`

/** A token for data that has no counter: it changes whenever the listed parts change. */
export function tokenOf(parts: unknown): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 16)
}

export { CONFLICT_MESSAGE }
