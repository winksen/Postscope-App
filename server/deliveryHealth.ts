/**
 * Health of each webhook destination and one incident per sustained failure. Retries stay bounded by the outbox; this
 * only decides what to tell an operator. A paused destination is muted: it is shown and never raises an incident.
 */
import { metadataDatabase } from './projectStore'
import { log } from './logger'

export const INCIDENT_AFTER_MS = 30 * 60_000

export type DeliveryState = 'healthy' | 'retrying' | 'failing' | 'paused'

export interface DeliveryHealth {
  state: DeliveryState
  /** Age of the oldest event not yet delivered or given up. */
  oldestWaitingSeconds: number
  nextRetryAt?: number
  /** Dead letters since the last successful delivery. */
  unrecoveredDead: number
}

export function deliveryHealth(projectId: string, destination: string, paused: boolean, now: number = Date.now()): DeliveryHealth {
  const row = metadataDatabase().transaction((tx) =>
    tx.get<{ oldest: number | null; next: number | null; tried: number | null; dead: number }>(
      `SELECT
         MIN(CASE WHEN state IN ('pending', 'delivering') THEN created_at END) AS oldest,
         MIN(CASE WHEN state = 'pending' THEN next_attempt_at END) AS next,
         MAX(CASE WHEN state IN ('pending', 'delivering') THEN attempts END) AS tried,
         COUNT(CASE WHEN state = 'dead' AND updated_at > COALESCE(
           (SELECT MAX(delivered_at) FROM outbox d WHERE d.project_id = outbox.project_id AND d.destination = outbox.destination), 0
         ) THEN 1 END) AS dead
       FROM outbox WHERE project_id = ? AND destination = ?`,
      projectId,
      destination
    )
  )
  const oldestWaitingSeconds = row?.oldest ? Math.max(0, Math.round((now - row.oldest) / 1000)) : 0
  const unrecoveredDead = row?.dead ?? 0
  const sustained = unrecoveredDead > 0 || oldestWaitingSeconds * 1000 >= INCIDENT_AFTER_MS
  const state: DeliveryState = paused ? 'paused' : sustained ? 'failing' : (row?.tried ?? 0) > 0 ? 'retrying' : 'healthy'
  return { state, oldestWaitingSeconds, unrecoveredDead, ...(row?.next ? { nextRetryAt: row.next } : {}) }
}

/** Destinations with an open incident. Kept in memory: after a restart a continuing outage is reported once again. */
const open = new Set<string>()

export const openIncidents = () => open.size
export const resetIncidents = () => open.clear()

/** Logs each incident once when it starts and once when deliveries recover, however many events fail in between. */
export function sweepIncidents(now: number = Date.now()): { opened: string[]; recovered: string[] } {
  const rows = metadataDatabase().transaction((tx) =>
    tx.all<{ project_id: string; id: string; paused: number }>('SELECT project_id, id, paused FROM integration_destinations')
  )
  const opened: string[] = []
  const recovered: string[] = []
  const seen = new Set<string>()
  for (const row of rows) {
    const key = `${row.project_id}/${row.id}`
    seen.add(key)
    const health = deliveryHealth(row.project_id, row.id, row.paused === 1, now)
    if (health.state === 'failing' && !open.has(key)) {
      open.add(key)
      opened.push(key)
      log.warn('Integration incident opened', {
        projectId: row.project_id,
        destination: row.id,
        oldestWaitingSeconds: health.oldestWaitingSeconds,
        deadLetters: health.unrecoveredDead,
      })
    } else if (health.state === 'healthy' && open.delete(key)) {
      recovered.push(key)
      log.info('Integration incident recovered', { projectId: row.project_id, destination: row.id })
    }
  }
  // A removed destination closes quietly.
  for (const key of open) if (!seen.has(key)) open.delete(key)
  return { opened, recovered }
}
