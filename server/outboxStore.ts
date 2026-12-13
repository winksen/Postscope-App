import { openField, sealField } from './fieldCrypto'
import { randomUUID } from 'node:crypto'
import { parseEvent, type IntegrationEvent, serializeEvent } from '../src/lib/integrationEvents'
import { classifyAttempt, nextAfter, OUTBOX_LIMITS, shortReason, type DeliveryAttempt, type OutboxState } from '../src/lib/outboxPolicy'
import { redactSecretsInText } from '../src/lib/secretPatterns'
import type { MetadataStore, Tx } from './metadataStore'

/**
 * The delivery outbox. `enqueueEvent` takes the transaction of the change it announces, so the event and the change are
 * committed together or not at all. Delivery is at least once: a worker that dies between sending and recording leaves a
 * lease that expires, the event is sent again with the same idempotency key (its event id), and the receiver discards the
 * repeat. Nothing is ever deleted by a failure; permanent errors stay as `dead` rows with the reason.
 */
interface Row {
  id: string
  project_id: string
  destination: string
  event_id: string
  event_type: string
  payload: string
  state: OutboxState
  attempts: number
  next_attempt_at: number
  lease_until: number | null
  last_status: number | null
  last_error: string | null
  created_at: number
  updated_at: number
  delivered_at: number | null
  requeues: number
}

export interface OutboxEntry {
  id: string
  projectId: string
  destination: string
  eventId: string
  eventType: string
  state: OutboxState
  attempts: number
  nextAttemptAt: number
  lastStatus?: number
  lastError?: string
  createdAt: number
  updatedAt: number
  deliveredAt?: number
  requeues: number
}

/** What a sender receives for one claimed event. The idempotency key is the event id and does not change between attempts. */
export interface Claimed extends OutboxEntry {
  payload: string
  idempotencyKey: string
}

const view = (row: Row): OutboxEntry => ({
  id: row.id,
  projectId: row.project_id,
  destination: row.destination,
  eventId: row.event_id,
  eventType: row.event_type,
  state: row.state,
  attempts: row.attempts,
  nextAttemptAt: row.next_attempt_at,
  ...(row.last_status !== null ? { lastStatus: row.last_status } : {}),
  ...(row.last_error ? { lastError: row.last_error } : {}),
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  ...(row.delivered_at !== null ? { deliveredAt: row.delivered_at } : {}),
  requeues: row.requeues,
})

export class OutboxError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'OutboxError'
  }
}

/**
 * Adds an event for one destination inside `tx`. The event is checked against the contract again here, so nothing that
 * breaks it is ever stored. Queuing the same event for the same destination twice keeps the first (`created: false`).
 */
export function enqueueEvent(
  tx: Tx,
  input: { event: IntegrationEvent; destination: string; now?: number }
): { id: string; created: boolean } {
  const now = input.now ?? Date.now()
  if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/.test(input.destination)) throw new OutboxError('The destination id is not valid.')
  const payload = serializeEvent(input.event)
  const checked = parseEvent(payload)
  if (!checked.ok) throw new OutboxError(`The event breaks the contract: ${checked.problems[0]}`)
  const existing = tx.get<{ id: string }>(
    'SELECT id FROM outbox WHERE project_id = ? AND destination = ? AND event_id = ?',
    input.event.projectId,
    input.destination,
    input.event.eventId
  )
  if (existing) return { id: existing.id, created: false }
  const backlog =
    tx.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM outbox WHERE project_id = ? AND state IN ('pending', 'delivering')",
      input.event.projectId
    )?.n ?? 0
  if (backlog >= OUTBOX_LIMITS.maxBacklog)
    throw new OutboxError(`This project already has ${OUTBOX_LIMITS.maxBacklog} undelivered events. Fix or remove the destination first.`)
  const id = randomUUID()
  tx.run(
    `INSERT INTO outbox (id, project_id, destination, event_id, event_type, payload, state, attempts, next_attempt_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?)`,
    id,
    input.event.projectId,
    input.destination,
    input.event.eventId,
    input.event.type,
    sealField(payload, 'outbox.payload', id),
    now,
    now,
    now
  )
  return { id, created: true }
}

/**
 * Takes up to `limit` events that are due and puts a lease on each. Events for a paused destination are left alone: they
 * wait, and their attempts and backoff do not move. An event whose lease ran out (the worker died) is due
 * again. The attempt is counted when it is claimed, not when it ends, so an event that keeps killing its worker still
 * reaches the cap and becomes dead instead of looping.
 */
export function claimDue(store: MetadataStore, now: number = Date.now(), limit = 20): Claimed[] {
  return store.transaction((tx) => {
    const rows = tx.all<Row>(
      `SELECT * FROM outbox
       WHERE ((state = 'pending' AND next_attempt_at <= ?) OR (state = 'delivering' AND lease_until <= ?))
         AND NOT EXISTS (SELECT 1 FROM integration_destinations d WHERE d.project_id = outbox.project_id AND d.id = outbox.destination AND d.paused = 1)
       ORDER BY next_attempt_at, created_at LIMIT ?`,
      now,
      now,
      limit
    )
    const claimed: Claimed[] = []
    for (const row of rows) {
      if (row.state === 'delivering' && row.attempts >= OUTBOX_LIMITS.maxAttempts) {
        tx.run(
          "UPDATE outbox SET state = 'dead', lease_until = NULL, last_error = ?, updated_at = ? WHERE id = ?",
          shortReason(`the worker stopped before finishing; gave up after ${row.attempts} attempts`),
          now,
          row.id
        )
        continue
      }
      tx.run(
        "UPDATE outbox SET state = 'delivering', attempts = attempts + 1, lease_until = ?, updated_at = ? WHERE id = ?",
        now + OUTBOX_LIMITS.leaseMs,
        now,
        row.id
      )
      claimed.push({
        ...view({ ...row, state: 'delivering', attempts: row.attempts + 1 }),
        payload: openField(row.payload, 'outbox.payload', row.id),
        idempotencyKey: row.event_id,
      })
    }
    return claimed
  })
}

/** Records how an attempt ended and moves the event to its next state. A completion for an event that is no longer held (its lease passed and another worker took it) is ignored. */
export function completeAttempt(store: MetadataStore, id: string, attempt: DeliveryAttempt, now: number = Date.now()): OutboxEntry | null {
  return store.transaction((tx) => {
    const row = tx.get<Row>('SELECT * FROM outbox WHERE id = ?', id)
    if (!row || row.state !== 'delivering') return null
    const outcome = classifyAttempt(attempt)
    const next = nextAfter(outcome, row.attempts, row.event_id, now)
    const reason = next.reason ? shortReason(redactSecretsInText(next.reason)) : null
    tx.run(
      `UPDATE outbox SET state = ?, next_attempt_at = ?, lease_until = NULL, last_status = ?, last_error = ?, updated_at = ?,
         delivered_at = ? WHERE id = ?`,
      next.state,
      next.nextAttemptAt,
      attempt.status ?? null,
      reason,
      now,
      next.state === 'delivered' ? now : null,
      id
    )
    return view({
      ...row,
      state: next.state,
      next_attempt_at: next.nextAttemptAt,
      last_status: attempt.status ?? null,
      last_error: reason,
      updated_at: now,
      delivered_at: next.state === 'delivered' ? now : null,
    })
  })
}

/** Claims what is due, hands each event to `send`, and records the result. A sender that throws counts as a transient failure. */
export async function deliverDue(
  store: MetadataStore,
  send: (event: Claimed) => Promise<DeliveryAttempt>,
  now: () => number = Date.now,
  limit = 20
): Promise<{ delivered: number; retrying: number; dead: number }> {
  const tally = { delivered: 0, retrying: 0, dead: 0 }
  for (const event of claimDue(store, now(), limit)) {
    let attempt: DeliveryAttempt
    try {
      attempt = await send(event)
    } catch (error) {
      attempt = { error: error instanceof Error ? error.message : 'the sender failed' }
    }
    const done = completeAttempt(store, event.id, attempt, now())
    if (done?.state === 'delivered') tally.delivered += 1
    else if (done?.state === 'dead') tally.dead += 1
    else if (done) tally.retrying += 1
  }
  return tally
}

export function listOutbox(
  store: MetadataStore,
  projectId: string,
  options: { state?: OutboxState; limit?: number; destination?: string } = {}
): OutboxEntry[] {
  const where = ['project_id = ?']
  const params: Array<string | number> = [projectId]
  if (options.state) {
    where.push('state = ?')
    params.push(options.state)
  }
  if (options.destination) {
    where.push('destination = ?')
    params.push(options.destination)
  }
  params.push(options.limit ?? 100)
  return store
    .transaction((tx) => tx.all<Row>(`SELECT * FROM outbox WHERE ${where.join(' AND ')} ORDER BY created_at DESC LIMIT ?`, ...params))
    .map(view)
}

export function outboxCounts(store: MetadataStore, projectId: string, destination?: string): Record<OutboxState, number> {
  const counts: Record<OutboxState, number> = { pending: 0, delivering: 0, delivered: 0, dead: 0 }
  const rows = store.transaction((tx) =>
    destination === undefined
      ? tx.all<{ state: OutboxState; n: number }>('SELECT state, COUNT(*) AS n FROM outbox WHERE project_id = ? GROUP BY state', projectId)
      : tx.all<{ state: OutboxState; n: number }>(
          'SELECT state, COUNT(*) AS n FROM outbox WHERE project_id = ? AND destination = ? GROUP BY state',
          projectId,
          destination
        )
  )
  for (const row of rows) counts[row.state] = row.n
  return counts
}

/** Puts a dead event back in the queue after the cause was fixed. The attempts start again; `requeues` keeps the history. */
export function requeueDead(store: MetadataStore, projectId: string, id: string, now: number = Date.now()): boolean {
  return store.transaction((tx) => {
    const row = tx.get<Row>('SELECT * FROM outbox WHERE id = ? AND project_id = ?', id, projectId)
    if (!row || row.state !== 'dead') return false
    tx.run(
      "UPDATE outbox SET state = 'pending', attempts = 0, next_attempt_at = ?, lease_until = NULL, requeues = requeues + 1, updated_at = ? WHERE id = ?",
      now,
      now,
      id
    )
    return true
  })
}

/** Removes delivered events older than `olderThanMs`. Dead events are never removed here. */
export function pruneDelivered(store: MetadataStore, olderThanMs: number, now: number = Date.now()): number {
  return store.transaction((tx) => {
    const before =
      tx.get<{ n: number }>("SELECT COUNT(*) AS n FROM outbox WHERE state = 'delivered' AND delivered_at < ?", now - olderThanMs)?.n ?? 0
    tx.run("DELETE FROM outbox WHERE state = 'delivered' AND delivered_at < ?", now - olderThanMs)
    return before
  })
}
