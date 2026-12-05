import { sha256Hex } from './sha256'

/**
 * The rules of the delivery outbox, kept apart from storage so they can be read and tested on their own.
 *
 * An event waits as `pending`, is `delivering` while one worker holds a lease on it, and ends as `delivered` or `dead`.
 * `dead` is a state to inspect, not a deletion: the payload, the attempts and the last problem stay until someone
 * requeues it or the project is removed.
 */
export const OUTBOX_STATES = ['pending', 'delivering', 'delivered', 'dead'] as const
export type OutboxState = (typeof OUTBOX_STATES)[number]

export const OUTBOX_LIMITS = {
  /** A claim that is not completed within this time is taken to have crashed and can be claimed again. */
  leaseMs: 120_000,
  maxAttempts: 8,
  baseDelayMs: 30_000,
  maxDelayMs: 6 * 3_600_000,
  /** Most undelivered events one project may hold, so a dead destination cannot grow the database without limit. */
  maxBacklog: 5_000,
  maxErrorLength: 200,
} as const

/** How a delivery attempt ended, as reported by the transport. */
export interface DeliveryAttempt {
  /** The HTTP status of the destination, when it answered. */
  status?: number
  /** A short description when it did not answer (timeout, connection refused). Never a body. */
  error?: string
  /** Why PostScope itself did not send (a destination the policy does not allow, a missing secret). Permanent: trying again changes nothing. */
  refused?: string
}

export type DeliveryOutcome = { kind: 'delivered' } | { kind: 'transient'; reason: string } | { kind: 'permanent'; reason: string }

/**
 * 2xx is delivered. A refusal that may pass on its own (timeouts, 408, 425, 429, 5xx, no answer) is transient and is
 * retried. Any other answer (a wrong address, a refused signature, a rejected body) will not change by trying again, so
 * it is permanent and the event goes to the dead letter state at once.
 */
export function classifyAttempt(attempt: DeliveryAttempt): DeliveryOutcome {
  const { status } = attempt
  if (attempt.refused) return { kind: 'permanent', reason: `not sent: ${attempt.refused}` }
  if (status === undefined) return { kind: 'transient', reason: attempt.error ? `no answer: ${attempt.error}` : 'no answer' }
  if (status >= 200 && status < 300) return { kind: 'delivered' }
  if (status === 408 || status === 425 || status === 429 || status >= 500)
    return { kind: 'transient', reason: `the destination answered ${status}` }
  if (status >= 300 && status < 400)
    return { kind: 'permanent', reason: `the destination answered ${status}, a redirect, which is not followed` }
  return { kind: 'permanent', reason: `the destination refused the event with ${status}` }
}

/**
 * The wait before attempt number `attempt + 1` (`attempt` is how many have been made): exponential from 30 seconds, capped
 * at 6 hours, with up to 20 percent added. The added part comes from the idempotency key, not from a random number, so the
 * schedule of one event is repeatable and many events do not all retry in the same second.
 */
export function backoffMs(attempt: number, key: string): number {
  const exponent = Math.min(Math.max(attempt - 1, 0), 20)
  const base = Math.min(OUTBOX_LIMITS.baseDelayMs * 2 ** exponent, OUTBOX_LIMITS.maxDelayMs)
  const jitter = (parseInt(sha256Hex(`${key}|${attempt}`).slice(0, 8), 16) / 0xffffffff) * 0.2
  return Math.round(base * (1 + jitter))
}

/** What the row becomes after an attempt. `attempts` already includes the attempt that just ended. */
export function nextAfter(
  outcome: DeliveryOutcome,
  attempts: number,
  key: string,
  now: number
): { state: OutboxState; nextAttemptAt: number; reason?: string } {
  if (outcome.kind === 'delivered') return { state: 'delivered', nextAttemptAt: now }
  if (outcome.kind === 'permanent') return { state: 'dead', nextAttemptAt: now, reason: outcome.reason }
  if (attempts >= OUTBOX_LIMITS.maxAttempts)
    return { state: 'dead', nextAttemptAt: now, reason: `${outcome.reason}; gave up after ${attempts} attempts` }
  return { state: 'pending', nextAttemptAt: now + backoffMs(attempts, key), reason: outcome.reason }
}

/** The text kept about a failure: short, one line, and with anything that looks like a credential removed by the caller. */
export function shortReason(reason: string): string {
  const line = reason.replace(/\s+/g, ' ').trim()
  return line.length > OUTBOX_LIMITS.maxErrorLength ? `${line.slice(0, OUTBOX_LIMITS.maxErrorLength - 3)}...` : line
}
