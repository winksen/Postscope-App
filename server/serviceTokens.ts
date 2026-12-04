import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import {
  MAX_ROTATION_GRACE_HOURS,
  MAX_TOKENS_PER_PROJECT,
  TOKEN_PREFIX,
  tokenLabel,
  tokenState,
  validateTokenRequest,
  type ParsedToken,
  type ServiceScope,
  type TokenState,
} from '../src/lib/serviceToken'
import { ProjectError, metadataDatabase } from './projectStore'

interface Row {
  id: string
  project_id: string
  name: string
  scopes: string
  secret_digest: string
  created_by: string
  created_at: number
  expires_at: number
  revoked_at: number | null
  revoked_by: string | null
  last_used_at: number | null
  use_count: number
  rotated_from: string | null
}

/** What a list shows. It never holds the secret or its digest. */
export interface ServiceTokenView {
  id: string
  label: string
  name: string
  scopes: ServiceScope[]
  state: TokenState
  createdBy: string
  createdAt: number
  expiresAt: number
  revokedAt?: number
  lastUsedAt?: number
  useCount: number
  rotatedFrom?: string
}

const digestOf = (secret: string): string => createHash('sha256').update(secret, 'utf8').digest('hex')

const view = (row: Row, now: number): ServiceTokenView => ({
  id: row.id,
  label: tokenLabel(row.id),
  name: row.name,
  scopes: JSON.parse(row.scopes) as ServiceScope[],
  state: tokenState({ expiresAt: row.expires_at, ...(row.revoked_at !== null ? { revokedAt: row.revoked_at } : {}) }, now),
  createdBy: row.created_by,
  createdAt: row.created_at,
  expiresAt: row.expires_at,
  ...(row.revoked_at !== null ? { revokedAt: row.revoked_at } : {}),
  ...(row.last_used_at !== null ? { lastUsedAt: row.last_used_at } : {}),
  useCount: row.use_count,
  ...(row.rotated_from ? { rotatedFrom: row.rotated_from } : {}),
})

/** Creates a token. The secret is returned here once and is not recoverable afterwards. */
export function createServiceToken(
  projectId: string,
  input: unknown,
  by: string,
  options: { rotatedFrom?: string; now?: number } = {}
): { token: string; record: ServiceTokenView } {
  const request = validateTokenRequest(input)
  if ('problem' in request) throw new ProjectError(400, request.problem)
  const now = options.now ?? Date.now()
  const id = randomBytes(6).toString('hex')
  const secret = randomBytes(32).toString('base64url')
  const expiresAt = now + request.lifetimeDays * 86_400_000
  metadataDatabase().transaction((tx) => {
    const live = tx.get<{ n: number }>(
      'SELECT COUNT(*) AS n FROM service_tokens WHERE project_id = ? AND revoked_at IS NULL AND expires_at > ?',
      projectId,
      now
    )
    if ((live?.n ?? 0) >= MAX_TOKENS_PER_PROJECT)
      throw new ProjectError(409, `A project can have at most ${MAX_TOKENS_PER_PROJECT} active service tokens.`)
    tx.run(
      'INSERT INTO service_tokens (id, project_id, name, scopes, secret_digest, created_by, created_at, expires_at, rotated_from) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      id,
      projectId,
      request.name,
      JSON.stringify(request.scopes),
      digestOf(secret),
      by,
      now,
      expiresAt,
      options.rotatedFrom ?? null
    )
  })
  const row = metadataDatabase().transaction((tx) => tx.get<Row>('SELECT * FROM service_tokens WHERE id = ?', id)) as Row
  return { token: `${TOKEN_PREFIX}_${id}_${secret}`, record: view(row, now) }
}

export function listServiceTokens(projectId: string, now: number = Date.now()): ServiceTokenView[] {
  return metadataDatabase()
    .transaction((tx) => tx.all<Row>('SELECT * FROM service_tokens WHERE project_id = ? ORDER BY created_at DESC, id LIMIT 200', projectId))
    .map((row) => view(row, now))
}

export function revokeServiceToken(projectId: string, id: string, by: string, now: number = Date.now()): ServiceTokenView {
  return metadataDatabase().transaction((tx) => {
    const row = tx.get<Row>('SELECT * FROM service_tokens WHERE id = ? AND project_id = ?', id, projectId)
    if (!row) throw new ProjectError(404, 'Token not found')
    if (row.revoked_at === null) tx.run('UPDATE service_tokens SET revoked_at = ?, revoked_by = ? WHERE id = ?', now, by, id)
    return view(tx.get<Row>('SELECT * FROM service_tokens WHERE id = ?', id) as Row, now)
  })
}

/**
 * Replaces a token with a new one that has the same name and scopes. The old token stops working at once, or after a
 * short grace period (at most 72 hours) so a pipeline can pick up the new secret without a failed run.
 */
export function rotateServiceToken(
  projectId: string,
  id: string,
  by: string,
  options: { graceHours?: unknown; lifetimeDays?: unknown; now?: number } = {}
): { token: string; record: ServiceTokenView; previous: ServiceTokenView } {
  const now = options.now ?? Date.now()
  const grace = options.graceHours ?? 0
  if (typeof grace !== 'number' || !Number.isFinite(grace) || grace < 0 || grace > MAX_ROTATION_GRACE_HOURS)
    throw new ProjectError(400, `graceHours must be from 0 to ${MAX_ROTATION_GRACE_HOURS}.`)
  const old = metadataDatabase().transaction((tx) =>
    tx.get<Row>('SELECT * FROM service_tokens WHERE id = ? AND project_id = ?', id, projectId)
  )
  if (!old) throw new ProjectError(404, 'Token not found')
  if (old.revoked_at !== null) throw new ProjectError(409, 'A revoked token cannot be rotated. Create a new one.')
  const created = createServiceToken(
    projectId,
    {
      name: old.name,
      scopes: JSON.parse(old.scopes) as ServiceScope[],
      ...(options.lifetimeDays !== undefined ? { lifetimeDays: options.lifetimeDays } : {}),
    },
    by,
    { rotatedFrom: id, now }
  )
  const endsAt = now + grace * 3_600_000
  metadataDatabase().transaction((tx) => {
    if (grace === 0) tx.run('UPDATE service_tokens SET revoked_at = ?, revoked_by = ? WHERE id = ?', now, by, id)
    else tx.run('UPDATE service_tokens SET expires_at = MIN(expires_at, ?) WHERE id = ?', endsAt, id)
  })
  const previous = listServiceTokens(projectId, now).find((item) => item.id === id) as ServiceTokenView
  return { ...created, previous }
}

export interface VerifiedToken {
  tokenId: string
  projectId: string
  scopes: ServiceScope[]
  name: string
  expiresAt: number
}

/**
 * Checks a presented token: it must exist, match its digest, not be revoked or expired, and carry the scope. Every
 * failure is the same `null`, so a caller cannot tell a wrong secret from an unknown, expired or revoked token. A
 * successful check records the use.
 */
export function verifyServiceToken(presented: ParsedToken, scope: ServiceScope, now: number = Date.now()): VerifiedToken | null {
  const row = metadataDatabase().transaction((tx) => tx.get<Row>('SELECT * FROM service_tokens WHERE id = ?', presented.id))
  // Compare against a digest even when the id is unknown so timing does not reveal which ids exist.
  const expected = Buffer.from(row?.secret_digest ?? '0'.repeat(64), 'hex')
  const actual = Buffer.from(digestOf(presented.secret), 'hex')
  const matches = expected.length === actual.length && timingSafeEqual(expected, actual)
  if (!row || !matches) return null
  if (row.revoked_at !== null || row.expires_at <= now) return null
  const scopes = JSON.parse(row.scopes) as ServiceScope[]
  if (!scopes.includes(scope)) return null
  metadataDatabase().transaction((tx) =>
    tx.run('UPDATE service_tokens SET last_used_at = ?, use_count = use_count + 1 WHERE id = ?', now, row.id)
  )
  return { tokenId: row.id, projectId: row.project_id, scopes, name: row.name, expiresAt: row.expires_at }
}
