import { buildEvent, type EventValidation } from './integrationEvents'

/**
 * What a project administrator manages about a destination, apart from storage: the shape of a destination, the health
 * of its signing key in words a person can act on, and the synthetic event that a connection test sends. The test event
 * is built here from nothing but ids and the time, so a test can never carry a finding, a collection or a secret.
 */
export const MAX_DESTINATIONS_PER_PROJECT = 10
export const KEY_WARNING_DAYS = 14

const DESTINATION_ID = /^[a-z0-9][a-z0-9-]{0,39}$/

export interface DestinationInput {
  id: string
  name: string
  url: string
}

export function validateDestinationInput(input: unknown): { ok: true; value: DestinationInput } | { ok: false; problem: string } {
  if (typeof input !== 'object' || input === null || Array.isArray(input))
    return { ok: false, problem: 'The destination must be an object.' }
  const record = input as Record<string, unknown>
  for (const key of Object.keys(record))
    if (!['id', 'name', 'url'].includes(key)) return { ok: false, problem: `The field "${key.slice(0, 40)}" is not allowed.` }
  const { id, name, url } = record
  if (typeof id !== 'string' || !DESTINATION_ID.test(id))
    return { ok: false, problem: 'The id must be 1 to 40 lowercase letters, digits or hyphens.' }
  // eslint-disable-next-line no-control-regex
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 80 || /[\u0000-\u001f]/.test(name))
    return { ok: false, problem: 'The name must be 1 to 80 characters.' }
  if (typeof url !== 'string' || url.length > 500) return { ok: false, problem: 'The address must be a text of at most 500 characters.' }
  return { ok: true, value: { id, name: name.trim(), url } }
}

export type KeyState = 'ok' | 'expiring' | 'expired' | 'missing'

export interface KeyHealth {
  state: KeyState
  /** What is wrong, in plain words. */
  message: string
  /** What to do about it, when something needs doing. */
  action?: string
  /** True when deliveries to this destination can be signed right now. */
  canSign: boolean
}

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10)

/**
 * The state of the signing key of one destination. `configuredKeyIds` are the ids the operator put in the environment
 * for this destination (never the secrets). `activeKeyId` is the key an administrator selected; without one the first
 * configured key signs.
 */
export function keyHealth(input: {
  configuredKeyIds: readonly string[]
  activeKeyId?: string | null
  expiresAt?: number | null
  now: number
}): KeyHealth {
  const { configuredKeyIds, activeKeyId, expiresAt, now } = input
  if (configuredKeyIds.length === 0)
    return {
      state: 'missing',
      message: 'No signing secret is configured for this destination, so nothing can be sent.',
      action: 'Ask the operator to add an entry for this project and destination to WEBHOOK_SECRETS, then restart.',
      canSign: false,
    }
  if (activeKeyId && !configuredKeyIds.includes(activeKeyId))
    return {
      state: 'missing',
      message: `The selected key ${activeKeyId} is no longer configured, so nothing can be sent.`,
      action: 'Select one of the configured keys, or ask the operator to restore this one in WEBHOOK_SECRETS.',
      canSign: false,
    }
  if (expiresAt !== null && expiresAt !== undefined) {
    if (expiresAt <= now)
      return {
        state: 'expired',
        message: `The signing key expired on ${day(expiresAt)}. Events for this destination are not sent until it is rotated.`,
        action: 'Add a new key to WEBHOOK_SECRETS, give it to the receiver, then rotate to it here.',
        canSign: false,
      }
    if (expiresAt - now <= KEY_WARNING_DAYS * 86_400_000)
      return {
        state: 'expiring',
        message: `The signing key expires on ${day(expiresAt)}.`,
        action: 'Add a new key to WEBHOOK_SECRETS, give it to the receiver, then rotate to it here.',
        canSign: true,
      }
  }
  return { state: 'ok', message: 'The signing key is configured.', canSign: true }
}

/** The event a connection test sends. It names the destination and nothing else. */
export function syntheticTestEvent(input: {
  projectId: string
  destinationId: string
  actorId: string
  now: Date
  nonce: string
}): EventValidation {
  return buildEvent({
    type: 'integration.test',
    occurredAt: input.now,
    projectId: input.projectId,
    actor: { kind: 'user', id: input.actorId },
    subject: { kind: 'integration', destinationId: input.destinationId },
    sourceKey: `test-${input.nonce}`,
  })
}

/** What a failed test means for the administrator, in one sentence. */
export function explainTestFailure(attempt: { status?: number; error?: string; refused?: string }): string {
  if (attempt.refused) return `PostScope did not send it: ${attempt.refused}.`
  if (attempt.status === undefined)
    return `The destination did not answer (${attempt.error ?? 'no answer'}). Check the address and that the receiver is running.`
  if (attempt.status === 401 || attempt.status === 403)
    return `The receiver refused the signature (${attempt.status}). Check that it holds the key shown here and that its clock is correct.`
  if (attempt.status === 404 || attempt.status === 410)
    return `The receiver has no such address (${attempt.status}). Check the path of the destination.`
  if (attempt.status >= 300 && attempt.status < 400)
    return `The receiver answered ${attempt.status}, a redirect. Redirects are not followed; use the final address.`
  if (attempt.status === 429) return 'The receiver is rate limiting this sender. Try again later.'
  if (attempt.status >= 500) return `The receiver failed (${attempt.status}). Try again later.`
  return `The receiver answered ${attempt.status}.`
}
