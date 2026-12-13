import { randomUUID } from 'node:crypto'
import {
  explainTestFailure,
  keyHealth,
  MAX_DESTINATIONS_PER_PROJECT,
  syntheticTestEvent,
  validateDestinationInput,
  type KeyHealth,
} from '../src/lib/integrationAdmin'
import type { DeliveryAttempt } from '../src/lib/outboxPolicy'
import { serializeEvent } from '../src/lib/integrationEvents'
import { listOutbox, outboxCounts, requeueDead } from './outboxStore'
import { deliveryHealth, type DeliveryHealth } from './deliveryHealth'
import { getWebhookPolicy, getWebhookSecrets } from './runtimeConfig'
import { ProjectError, metadataDatabase } from './projectStore'
import { checkDestination, sendWebhook, type Lookup, type Transport } from './webhooks'

/**
 * Administration of webhook destinations for a project. Only project administrators reach these functions (the API checks
 * the role before calling them). A secret is never read, written or returned here: the operator keeps them in the
 * environment, and an administrator chooses which configured key id signs and when it expires. What comes back is a
 * redacted view: the host of a destination (the path may hold a token), key ids, states and short failure reasons.
 */
interface Row {
  project_id: string
  id: string
  name: string
  url: string
  paused: number
  active_key_id: string | null
  key_expires_at: number | null
  key_rotated_at: number | null
  last_test_at: number | null
  last_test_ok: number | null
  last_test_note: string | null
  created_by: string
  created_at: number
  updated_by: string
  updated_at: number
}

export interface DestinationView {
  id: string
  name: string
  /** Scheme and host only. */
  address: string
  paused: boolean
  key: KeyHealth & { configuredKeyIds: string[]; activeKeyId?: string; expiresAt?: number; rotatedAt?: number }
  lastTest?: { at: number; ok: boolean; note: string }
  delivery: { pending: number; delivering: number; delivered: number; dead: number }
  health: DeliveryHealth
  /** The latest dead letters, with the reason only. */
  failures: Array<{ eventType: string; at: number; attempts: number; reason: string }>
  updatedBy: string
  updatedAt: number
}

const keyIdsFor = (projectId: string, destinationId: string) =>
  getWebhookSecrets()
    .filter((key) => key.projectId === projectId && key.destinationId === destinationId)
    .map((key) => key.keyId)

function hostOf(url: string): string {
  try {
    return `${new URL(url).protocol}//${new URL(url).host}`
  } catch {
    return 'invalid address'
  }
}

function view(row: Row, now: number): DestinationView {
  const configuredKeyIds = keyIdsFor(row.project_id, row.id)
  const health = keyHealth({ configuredKeyIds, activeKeyId: row.active_key_id, expiresAt: row.key_expires_at, now })
  const store = metadataDatabase()
  const delivery = outboxCounts(store, row.project_id, row.id)
  return {
    id: row.id,
    name: row.name,
    address: hostOf(row.url),
    paused: row.paused === 1,
    key: {
      ...health,
      configuredKeyIds,
      ...(row.active_key_id ? { activeKeyId: row.active_key_id } : {}),
      ...(row.key_expires_at !== null ? { expiresAt: row.key_expires_at } : {}),
      ...(row.key_rotated_at !== null ? { rotatedAt: row.key_rotated_at } : {}),
    },
    ...(row.last_test_at !== null
      ? { lastTest: { at: row.last_test_at, ok: row.last_test_ok === 1, note: row.last_test_note ?? '' } }
      : {}),
    delivery,
    health: deliveryHealth(row.project_id, row.id, row.paused === 1, now),
    failures: listOutbox(store, row.project_id, { state: 'dead', limit: 5, destination: row.id }).map((entry) => ({
      eventType: entry.eventType,
      at: entry.updatedAt,
      attempts: entry.attempts,
      reason: entry.lastError ?? 'unknown',
    })),
    updatedBy: row.updated_by,
    updatedAt: row.updated_at,
  }
}

const rowOf = (projectId: string, id: string): Row => {
  const row = metadataDatabase().transaction((tx) =>
    tx.get<Row>('SELECT * FROM integration_destinations WHERE project_id = ? AND id = ?', projectId, id)
  )
  if (!row) throw new ProjectError(404, 'Destination not found')
  return row
}

export function listDestinations(projectId: string, now: number = Date.now()): DestinationView[] {
  return metadataDatabase()
    .transaction((tx) => tx.all<Row>('SELECT * FROM integration_destinations WHERE project_id = ? ORDER BY name COLLATE NOCASE', projectId))
    .map((row) => view(row, now))
}

/** The full record, for delivery. Never sent to a browser. */
export function destinationForDelivery(projectId: string, id: string) {
  const row = rowOf(projectId, id)
  return {
    id: row.id,
    projectId: row.project_id,
    url: row.url,
    activeKeyId: row.active_key_id,
    keyExpiresAt: row.key_expires_at,
    paused: row.paused === 1,
  }
}

export function saveDestination(projectId: string, input: unknown, by: string, now: number = Date.now()): DestinationView {
  const checked = validateDestinationInput(input)
  if (!checked.ok) throw new ProjectError(400, checked.problem)
  const allowed = checkDestination(checked.value.url, getWebhookPolicy())
  if (!allowed.ok) throw new ProjectError(400, `This address is not allowed: ${allowed.reason}.`)
  metadataDatabase().transaction((tx) => {
    const existing = tx.get<{ id: string }>(
      'SELECT id FROM integration_destinations WHERE project_id = ? AND id = ?',
      projectId,
      checked.value.id
    )
    if (!existing) {
      const count = tx.get<{ n: number }>('SELECT COUNT(*) AS n FROM integration_destinations WHERE project_id = ?', projectId)?.n ?? 0
      if (count >= MAX_DESTINATIONS_PER_PROJECT)
        throw new ProjectError(400, `A project can have at most ${MAX_DESTINATIONS_PER_PROJECT} destinations.`)
      tx.run(
        'INSERT INTO integration_destinations (project_id, id, name, url, created_by, created_at, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        projectId,
        checked.value.id,
        checked.value.name,
        checked.value.url,
        by,
        now,
        by,
        now
      )
    } else {
      tx.run(
        'UPDATE integration_destinations SET name = ?, url = ?, updated_by = ?, updated_at = ? WHERE project_id = ? AND id = ?',
        checked.value.name,
        checked.value.url,
        by,
        now,
        projectId,
        checked.value.id
      )
    }
  })
  return view(rowOf(projectId, checked.value.id), now)
}

export function setPaused(projectId: string, id: string, paused: boolean, by: string, now: number = Date.now()): DestinationView {
  rowOf(projectId, id)
  metadataDatabase().transaction((tx) =>
    tx.run(
      'UPDATE integration_destinations SET paused = ?, updated_by = ?, updated_at = ? WHERE project_id = ? AND id = ?',
      paused ? 1 : 0,
      by,
      now,
      projectId,
      id
    )
  )
  return view(rowOf(projectId, id), now)
}

/**
 * Selects the key that signs from now on. It must be one the operator configured for this destination, so rotation never
 * makes a destination unsendable by naming a key that does not exist. The previous key stays valid for receivers until the
 * operator removes it. `expiresAt` (a time in milliseconds) is when the new key stops being used for sending.
 */
export function rotateKey(
  projectId: string,
  id: string,
  input: { keyId?: unknown; expiresAt?: unknown },
  by: string,
  now: number = Date.now()
): DestinationView {
  rowOf(projectId, id)
  const configured = keyIdsFor(projectId, id)
  if (typeof input.keyId !== 'string' || !configured.includes(input.keyId))
    throw new ProjectError(
      400,
      configured.length === 0
        ? 'No signing key is configured for this destination yet. Ask the operator to add one to WEBHOOK_SECRETS.'
        : `Choose one of the configured keys: ${configured.join(', ')}.`
    )
  let expiresAt: number | null = null
  if (input.expiresAt !== undefined && input.expiresAt !== null) {
    if (typeof input.expiresAt !== 'number' || !Number.isFinite(input.expiresAt) || input.expiresAt <= now)
      throw new ProjectError(400, 'The expiry must be a time in the future.')
    expiresAt = input.expiresAt
  }
  metadataDatabase().transaction((tx) =>
    tx.run(
      'UPDATE integration_destinations SET active_key_id = ?, key_expires_at = ?, key_rotated_at = ?, updated_by = ?, updated_at = ? WHERE project_id = ? AND id = ?',
      input.keyId as string,
      expiresAt,
      now,
      by,
      now,
      projectId,
      id
    )
  )
  return view(rowOf(projectId, id), now)
}

/** Removes a destination. Events still waiting for it become dead letters with the reason, so nothing is sent and nothing silently disappears. */
export function removeDestination(projectId: string, id: string, by: string, now: number = Date.now()): void {
  rowOf(projectId, id)
  metadataDatabase().transaction((tx) => {
    tx.run(
      "UPDATE outbox SET state = 'dead', lease_until = NULL, last_error = ?, updated_at = ? WHERE project_id = ? AND destination = ? AND state IN ('pending', 'delivering')",
      `the destination was removed by ${by.slice(0, 40)}`,
      now,
      projectId,
      id
    )
    tx.run('DELETE FROM integration_destinations WHERE project_id = ? AND id = ?', projectId, id)
  })
}

/**
 * Puts the dead letters of a destination back in the queue after the cause was fixed (a rotated key, a restored receiver).
 * Replay is safe because an event keeps its event id: it is sent with the same idempotency key, so a receiver that already
 * handled it discards the repeat. With `eventId` only that event is replayed. Nothing new is created and nothing is
 * rewritten: the payload that was stored is the payload that is sent again.
 */
export function replayDead(
  projectId: string,
  destinationId: string,
  options: { eventId?: unknown } = {},
  now: number = Date.now()
): { requeued: number } {
  rowOf(projectId, destinationId)
  if (options.eventId !== undefined && (typeof options.eventId !== 'string' || !/^evt_[0-9a-f]{32}$/.test(options.eventId)))
    throw new ProjectError(400, 'eventId must be an event id.')
  const store = metadataDatabase()
  let requeued = 0
  for (const entry of listOutbox(store, projectId, { state: 'dead', destination: destinationId, limit: 500 }))
    if ((options.eventId === undefined || entry.eventId === options.eventId) && requeueDead(store, projectId, entry.id, now)) requeued += 1
  return { requeued }
}

export interface TestDeps {
  lookup?: Lookup
  transport?: Transport
  now?: () => number
}

/**
 * Sends one synthetic event to a destination and records the result. The body is built from ids and the time only (see
 * `syntheticTestEvent`); no finding, collection, evidence or secret is read. It is sent directly and is not queued, so a
 * test never creates a retry and never appears as an event for the receiver's backlog. A test works while a destination is
 * paused, since it is an explicit request by an administrator.
 */
export async function testDestination(
  projectId: string,
  id: string,
  actor: string,
  deps: TestDeps = {}
): Promise<{ ok: boolean; status?: number; note: string }> {
  const row = rowOf(projectId, id)
  const now = deps.now ?? Date.now
  const built = syntheticTestEvent({ projectId, destinationId: id, actorId: actor, now: new Date(now()), nonce: randomUUID() })
  if (!built.ok) throw new ProjectError(500, 'The test event could not be built.')
  const attempt: DeliveryAttempt = await sendWebhook({
    destination: { id: row.id, projectId, url: row.url, activeKeyId: row.active_key_id, keyExpiresAt: row.key_expires_at },
    event: {
      payload: serializeEvent(built.event),
      idempotencyKey: built.event.eventId,
      eventType: built.event.type,
      eventId: built.event.eventId,
    },
    now,
    lookup: deps.lookup,
    transport: deps.transport,
  })
  const ok = attempt.status !== undefined && attempt.status >= 200 && attempt.status < 300
  const note = ok ? `The receiver answered ${attempt.status}.` : explainTestFailure(attempt)
  metadataDatabase().transaction((tx) =>
    tx.run(
      'UPDATE integration_destinations SET last_test_at = ?, last_test_ok = ?, last_test_note = ? WHERE project_id = ? AND id = ?',
      now(),
      ok ? 1 : 0,
      note,
      projectId,
      id
    )
  )
  return { ok, ...(attempt.status !== undefined ? { status: attempt.status } : {}), note }
}
