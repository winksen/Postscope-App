import type { IncomingMessage, ServerResponse } from 'node:http'
import { sendJson } from './http'
import { authFailures, getClientIp } from './security'
import { getRateLimits } from './runtimeConfig'
import { bearerServiceToken } from '../src/lib/serviceToken'
import { verifyServiceToken, type VerifiedToken } from './serviceTokens'

/**
 * Routes under `/api/ingest/` are for CI and are authenticated only by a service token. They never use the team identity
 * of a person, and a service token is accepted nowhere else: every other route ignores the `Authorization` header, so a
 * token cannot read collections, members, policy or reports.
 */
export const INGEST_PREFIX = '/api/ingest/'

const NOT_AUTHENTICATED = { error: 'A valid service token is required.' }

/** Returns the verified token, or answers 401 or 429 and returns null. A wrong token and an expired or revoked one look the same. */
export function requireIngestToken(req: IncomingMessage, res: ServerResponse): VerifiedToken | null {
  const ip = getClientIp(req)
  const limit = getRateLimits().authFailuresPer15Min
  if (authFailures.peek(ip) >= limit) {
    sendJson(res, 429, { error: 'Too many failed attempts. Try again later.' }, { 'Retry-After': '900' })
    return null
  }
  const presented = bearerServiceToken(req.headers.authorization)
  const verified = presented ? verifyServiceToken(presented, 'ingest') : null
  if (!verified) {
    authFailures.record(ip, limit)
    sendJson(res, 401, NOT_AUTHENTICATED, { 'WWW-Authenticate': 'Bearer realm="postscope-ingest"' })
    return null
  }
  return verified
}

/** `GET /api/ingest/self`: lets a pipeline check its token before it uploads. It reveals the project id and the scopes of that token only. */
export async function handleIngestApi(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
  if (!url.pathname.startsWith(INGEST_PREFIX)) return false
  if (url.pathname === `${INGEST_PREFIX}self`) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'GET, HEAD' })
      return true
    }
    const token = requireIngestToken(req, res)
    if (!token) return true
    sendJson(res, 200, {
      projectId: token.projectId,
      tokenId: token.tokenId,
      name: token.name,
      scopes: token.scopes,
      expiresAt: token.expiresAt,
    })
    return true
  }
  const token = requireIngestToken(req, res)
  if (!token) return true
  sendJson(res, 404, { error: 'Not found' })
  return true
}
