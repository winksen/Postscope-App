import { createHmac, timingSafeEqual } from 'node:crypto'
import dns from 'node:dns'
import https from 'node:https'
import net from 'node:net'
import type { DeliveryAttempt } from '../src/lib/outboxPolicy'
import { keyHealth } from '../src/lib/integrationAdmin'
import { isPrivateAddress } from '../src/lib/networkAddress'
import { redactSecretsInText } from '../src/lib/secretPatterns'
import type { Claimed } from './outboxStore'
import { getWebhookPolicy, getWebhookSecrets } from './runtimeConfig'

/**
 * Webhook delivery for the outbox. The body is the canonical event JSON and is signed with HMAC-SHA256 over
 * `<timestamp>.<body>`, so a signature cannot be replayed on another body and a captured request goes stale. Where the
 * request may go is decided here, not by whoever configured the destination: https only, a host on the operator's
 * allowlist, a name that resolves only to public addresses (checked once, and the connection is made to the address that
 * was checked, so the name cannot change between the check and the connection), and no redirects.
 */
export const SIGNATURE_HEADER = 'X-PostScope-Signature'
export const SIGNATURE_TOLERANCE_SECONDS = 300
export const WEBHOOK_TIMEOUT_MS = 10_000

export interface WebhookSecret {
  keyId: string
  secret: string
}

/** `t=<unix seconds>,k=<key id>,v1=<hex>` */
export function signWebhook(secret: WebhookSecret, body: string, timestampSeconds: number): string {
  const digest = createHmac('sha256', secret.secret).update(`${timestampSeconds}.${body}`, 'utf8').digest('hex')
  return `t=${timestampSeconds},k=${secret.keyId},v1=${digest}`
}

export type VerifyResult =
  { ok: true; timestamp: number } | { ok: false; reason: 'missing' | 'malformed' | 'unknown-key' | 'stale' | 'mismatch' }

/**
 * What a receiver does with a delivery. Checks the format, the key, the age (both too old and too far in the future) and
 * the signature, comparing in constant time. A receiver should also keep the event ids it has seen for as long as the
 * tolerance (see `ReplayGuard`) so a captured request cannot be sent again inside that window.
 */
export function verifyWebhook(
  header: string | undefined,
  body: string,
  secrets: readonly WebhookSecret[],
  nowSeconds: number,
  toleranceSeconds = SIGNATURE_TOLERANCE_SECONDS
): VerifyResult {
  if (!header) return { ok: false, reason: 'missing' }
  const fields = new Map(header.split(',').map((part) => part.trim().split('=', 2) as [string, string]))
  const t = Number(fields.get('t'))
  const keyId = fields.get('k')
  const given = fields.get('v1')
  if (!Number.isInteger(t) || !keyId || !given || !/^[0-9a-f]{64}$/.test(given)) return { ok: false, reason: 'malformed' }
  const secret = secrets.find((item) => item.keyId === keyId)
  if (!secret) return { ok: false, reason: 'unknown-key' }
  if (Math.abs(nowSeconds - t) > toleranceSeconds) return { ok: false, reason: 'stale' }
  const expected = createHmac('sha256', secret.secret).update(`${t}.${body}`, 'utf8').digest()
  return timingSafeEqual(expected, Buffer.from(given, 'hex')) ? { ok: true, timestamp: t } : { ok: false, reason: 'mismatch' }
}

/** Receiver side: remembers event ids for the tolerance window so an exact replay inside it is recognised. */
export class ReplayGuard {
  private readonly seen = new Map<string, number>()
  constructor(private readonly windowSeconds = SIGNATURE_TOLERANCE_SECONDS * 2) {}
  /** True the first time an id is seen inside the window, false for a repeat. */
  accept(eventId: string, nowSeconds: number): boolean {
    for (const [id, at] of this.seen) if (nowSeconds - at > this.windowSeconds) this.seen.delete(id)
    if (this.seen.has(eventId)) return false
    this.seen.set(eventId, nowSeconds)
    return true
  }
}

export interface WebhookDestination {
  id: string
  projectId: string
  url: string
  /** The key an administrator selected. Without one the first configured key signs. */
  activeKeyId?: string | null
  /** When the signing key stops being accepted for sending. */
  keyExpiresAt?: number | null
}

export interface WebhookPolicy {
  allowedHosts: readonly string[]
  internalHosts: readonly string[]
}

const hostMatches = (host: string, patterns: readonly string[]) =>
  patterns.some((pattern) =>
    pattern.startsWith('*.') ? host.endsWith(pattern.slice(1)) && host.length > pattern.length - 1 : host === pattern
  )

export type DestinationCheck = { ok: true; url: URL; internal: boolean } | { ok: false; reason: string }

/** The part of the policy that needs no network: scheme, credentials, port, literal addresses and the allowlist. */
export function checkDestination(raw: string, policy: WebhookPolicy): DestinationCheck {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return { ok: false, reason: 'the destination address is not valid' }
  }
  if (url.protocol !== 'https:') return { ok: false, reason: 'only https destinations are allowed' }
  if (url.username || url.password) return { ok: false, reason: 'a destination address must not contain credentials' }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  const internal = hostMatches(host, policy.internalHosts)
  if (net.isIP(host) !== 0 && !internal) return { ok: false, reason: 'a destination must be a host name, not an address' }
  if (!hostMatches(host, policy.allowedHosts) && !internal)
    return { ok: false, reason: `the host ${host.slice(0, 60)} is not on the webhook allowlist` }
  if (isPrivateAddress(host) && !internal) return { ok: false, reason: 'private, loopback and metadata destinations are not allowed' }
  if (url.port && url.port !== '443' && !internal) return { ok: false, reason: 'only the standard https port is allowed' }
  return { ok: true, url, internal }
}

export type Lookup = (host: string) => Promise<Array<{ address: string; family: number }>>
const defaultLookup: Lookup = (host) => dns.promises.lookup(host, { all: true, verbatim: true })

/**
 * Resolves the host once and returns the address to connect to. Every address the name resolves to must be public
 * (a name with one public and one private answer is refused, as that is the shape of a rebinding attempt) unless the host
 * is named in the internal-integration policy.
 */
export async function resolveDestination(
  host: string,
  internal: boolean,
  lookup: Lookup = defaultLookup
): Promise<{ ok: true; address: string; family: number } | { ok: false; reason: string }> {
  let answers: Array<{ address: string; family: number }>
  try {
    answers = await lookup(host)
  } catch {
    return { ok: false, reason: 'the destination host could not be resolved' }
  }
  if (answers.length === 0) return { ok: false, reason: 'the destination host has no address' }
  if (!internal && answers.some((answer) => isPrivateAddress(answer.address)))
    return { ok: false, reason: 'the destination host resolves to a private or loopback address' }
  return { ok: true, address: answers[0].address, family: answers[0].family }
}

export interface OutgoingRequest {
  /** The address that was checked. The connection goes here and nowhere else. */
  address: string
  family: number
  hostname: string
  port: number
  path: string
  headers: Record<string, string>
  body: string
  timeoutMs: number
}
export type Transport = (request: OutgoingRequest) => Promise<{ status: number }>

/** Sends to the checked address, names the host for the certificate and the Host header, ignores the response body and never follows a redirect. */
export const httpsTransport: Transport = (request) =>
  new Promise((resolve, reject) => {
    const req = https.request(
      {
        host: request.address,
        family: request.family,
        port: request.port,
        path: request.path,
        method: 'POST',
        servername: net.isIP(request.hostname) ? undefined : request.hostname,
        headers: { ...request.headers, Host: request.hostname, 'Content-Length': String(Buffer.byteLength(request.body)) },
        timeout: request.timeoutMs,
        // The name was resolved once, above. This keeps the connection from resolving it again.
        lookup: (_host, _options, callback) => callback(null, request.address, request.family),
      },
      (response) => {
        response.resume()
        response.on('end', () => resolve({ status: response.statusCode ?? 0 }))
        response.on('error', reject)
      }
    )
    req.on('timeout', () => req.destroy(new Error('timeout')))
    req.on('error', reject)
    req.end(request.body)
  })

export interface SendOptions {
  destination: WebhookDestination
  event: Pick<Claimed, 'payload' | 'idempotencyKey' | 'eventType' | 'eventId'>
  now?: () => number
  policy?: WebhookPolicy
  secrets?: readonly (WebhookSecret & { projectId: string; destinationId: string })[]
  lookup?: Lookup
  transport?: Transport
}

const brief = (error: unknown): string => {
  const text = error instanceof Error ? ((error as NodeJS.ErrnoException).code ?? error.message) : 'failed'
  return redactSecretsInText(String(text)).slice(0, 60)
}

/**
 * Delivers one claimed outbox event. The result is what the outbox needs: a status when the destination answered, a short
 * error when it did not. A destination the policy refuses is reported as `refused`, so the event becomes dead with the reason instead of being retried forever against an address that will never be allowed.
 */
export async function sendWebhook(options: SendOptions): Promise<DeliveryAttempt> {
  const policy = options.policy ?? getWebhookPolicy()
  const checked = checkDestination(options.destination.url, policy)
  if (!checked.ok) return { refused: checked.reason }
  const keys = (options.secrets ?? getWebhookSecrets()).filter(
    (item) => item.projectId === options.destination.projectId && item.destinationId === options.destination.id
  )
  const health = keyHealth({
    configuredKeyIds: keys.map((key) => key.keyId),
    activeKeyId: options.destination.activeKeyId,
    expiresAt: options.destination.keyExpiresAt,
    now: options.now?.() ?? Date.now(),
  })
  if (!health.canSign) return { refused: health.message }
  const signing = (options.destination.activeKeyId && keys.find((key) => key.keyId === options.destination.activeKeyId)) || keys[0]
  const resolved = await resolveDestination(checked.url.hostname.replace(/^\[|\]$/g, ''), checked.internal, options.lookup)
  if (!resolved.ok)
    return /could not be resolved|no address/.test(resolved.reason) ? { error: resolved.reason } : { refused: resolved.reason }
  const timestamp = Math.floor((options.now?.() ?? Date.now()) / 1000)
  const body = options.event.payload
  const request: OutgoingRequest = {
    address: resolved.address,
    family: resolved.family,
    hostname: checked.url.hostname.replace(/^\[|\]$/g, ''),
    port: checked.url.port ? Number(checked.url.port) : 443,
    path: `${checked.url.pathname}${checked.url.search}`,
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': 'PostScope-Webhook/1',
      'Idempotency-Key': options.event.idempotencyKey,
      'X-PostScope-Event': options.event.eventType,
      'X-PostScope-Event-Id': options.event.eventId,
      [SIGNATURE_HEADER]: signWebhook(signing, body, timestamp),
    },
    body,
    timeoutMs: WEBHOOK_TIMEOUT_MS,
  }
  try {
    const { status } = await (options.transport ?? httpsTransport)(request)
    return { status }
  } catch (error) {
    return { error: brief(error) }
  }
}
