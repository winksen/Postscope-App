import type { IncomingMessage, ServerResponse } from 'node:http'
import { HttpError, readJsonText, sendJson } from './http'
import { MAX_INGEST_BYTES, validateScanIngest, type ScanIngest } from '../src/lib/scanIngest'
import { IDEMPOTENCY_KEY, evaluateTrust } from '../src/lib/ciTrust'
import { AuditUnavailableError, recordAudit, recordAuditAttempt } from './auditLog'
import { storeCiScan } from './ciScans'
import { checkSignature, getBinding } from './ingestTrust'
import { getProjectPolicy } from './projectPolicy'
import { ProjectError } from './projectStore'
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

/** Reads and validates the body. Answers the error itself (and returns null) for a body that is too large, invalid or aimed at another project. */
async function readAndValidate(
  req: IncomingMessage,
  res: ServerResponse,
  token: VerifiedToken
): Promise<{ scan: ScanIngest; text: string } | null> {
  let text: string
  try {
    text = await readJsonText(req, MAX_INGEST_BYTES)
  } catch (error) {
    if (error instanceof HttpError) {
      sendJson(res, error.status, { ok: false, problems: [error.message] }, error.headers)
      return null
    }
    throw error
  }
  const result = validateScanIngest(text)
  if (!result.ok) {
    sendJson(res, 422, result)
    return null
  }
  // A document that names another project is refused like any other invalid document, so a token cannot probe project ids.
  if (result.scan.project !== undefined && result.scan.project !== token.projectId) {
    sendJson(res, 422, { ok: false, problems: ['project does not match the project of this token.'] })
    return null
  }
  return { scan: result.scan, text }
}

/** `GET /api/ingest/self`: lets a pipeline check its token before it uploads. It reveals the project id and the scopes of that token only. */
export async function handleIngestApi(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
  try {
    return await ingestRoutes(req, res, url)
  } catch (error) {
    if (!(error instanceof AuditUnavailableError)) throw error
    sendJson(res, error.status, { error: error.message })
    return true
  }
}

async function ingestRoutes(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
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
  if (url.pathname === `${INGEST_PREFIX}scans`) {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'POST' })
      return true
    }
    const token = requireIngestToken(req, res)
    if (!token) return true
    const key = req.headers['idempotency-key']
    if (typeof key !== 'string' || !IDEMPOTENCY_KEY.test(key)) {
      sendJson(res, 400, {
        error: 'An Idempotency-Key header of 8 to 100 letters, digits, dots, dashes, colons or underscores is required.',
      })
      return true
    }
    const read = await readAndValidate(req, res, token)
    if (!read) return true
    const parsed = read.scan
    const signature = checkSignature(token.projectId, req.headers['x-postscope-signature'], read.text)
    if (signature === 'invalid') {
      authFailures.record(getClientIp(req), getRateLimits().authFailuresPer15Min)
      sendJson(res, 401, { error: 'The signature does not match.' })
      return true
    }
    const verdict = evaluateTrust({
      binding: getBinding(token.projectId),
      signatureValid: signature === 'valid',
      run: parsed.run,
      policyDigest: parsed.policy.digest,
      activePolicyDigest: getProjectPolicy(token.projectId)?.digest ?? 'none',
      now: Date.now(),
    })
    const reason =
      verdict.trust === 'verified'
        ? 'Signed with a key this project trusts, from the configured repository, branch and workflow, on a recent run.'
        : verdict.reasons.join(' ')
    await recordAuditAttempt({ method: 'POST', path: url.pathname, user: `token:${token.tokenId}`, ip: getClientIp(req) })
    let stored: ReturnType<typeof storeCiScan>
    try {
      stored = storeCiScan(token.projectId, token.tokenId, key, parsed, { trust: verdict.trust, reason })
    } catch (error) {
      if (error instanceof ProjectError) {
        sendJson(res, error.status, { error: error.message })
        return true
      }
      throw error
    }
    await recordAudit({
      action: 'ingest.scan',
      id: token.projectId,
      target: `${stored.scan.id}:${token.tokenId}`,
      actor: `token:${token.tokenId}`,
      ip: getClientIp(req),
    })
    sendJson(res, stored.duplicate ? 200 : 201, { ...stored.scan, duplicate: stored.duplicate })
    return true
  }
  if (url.pathname === `${INGEST_PREFIX}validate`) {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'POST' })
      return true
    }
    const token = requireIngestToken(req, res)
    if (!token) return true
    const read = await readAndValidate(req, res, token)
    if (!read) return true
    const parsed = read.scan
    // Validation only: nothing is stored here.
    sendJson(res, 200, { ok: true, findings: parsed.findings.length, analysis: parsed.analysis, project: token.projectId })
    return true
  }
  const token = requireIngestToken(req, res)
  if (!token) return true
  sendJson(res, 404, { error: 'Not found' })
  return true
}
