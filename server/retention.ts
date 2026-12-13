import { createHash } from 'node:crypto'
import { deleteCollection, listCollections, withLibraryScope } from './libraryStore'
import { assertNotHeld } from './projectLifecycle'
import { ProjectError, metadataDatabase } from './projectStore'
import { forgetRevision } from './revisions'

/**
 * Retention for one project: CI scans, older collection versions and finished webhook deliveries. Nothing is removed on
 * a schedule. An administrator previews the exact list and applies that list by its digest. The newest version of each
 * collection and every version with an approval are kept. The audit log is not touched by project retention.
 */
export interface RetentionPolicy {
  /** Days to keep, or null to keep everything of that kind. */
  scanDays: number | null
  versionDays: number | null
  deliveryDays: number | null
}

export interface RetentionPlan {
  policy: RetentionPolicy
  scans: string[]
  versions: string[]
  deliveries: string[]
  /** Old versions that stay, and why. */
  protected: { id: string; reason: 'latest version' | 'approved evidence' }[]
  /** What is left after applying the plan. */
  remaining: { scans: number; versions: number; deliveries: number; versionBytes: number }
  digest: string
}

const NONE: RetentionPolicy = { scanDays: null, versionDays: null, deliveryDays: null }
const KEYS = Object.keys(NONE) as (keyof RetentionPolicy)[]
const DAY = 86_400_000

export function parseRetentionPolicy(input: unknown): RetentionPolicy {
  const source = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>
  const unknown = Object.keys(source).filter((key) => !(KEYS as string[]).includes(key))
  if (unknown.length) throw new ProjectError(400, `Unknown retention setting "${unknown[0].slice(0, 40)}".`)
  return Object.fromEntries(
    KEYS.map((key) => {
      const value = source[key] ?? null
      if (value !== null && !(Number.isInteger(value) && (value as number) >= 1 && (value as number) <= 3650))
        throw new ProjectError(400, `${key} must be a whole number of days from 1 to 3650, or null.`)
      return [key, value]
    })
  ) as unknown as RetentionPolicy
}

export function getRetentionPolicy(projectId: string): RetentionPolicy {
  const row = metadataDatabase().transaction((tx) =>
    tx.get<{ value: string }>('SELECT value FROM meta WHERE key = ?', `retention:${projectId}`)
  )
  return row ? (JSON.parse(row.value) as RetentionPolicy) : NONE
}

export function setRetentionPolicy(projectId: string, input: unknown): RetentionPolicy {
  const policy = parseRetentionPolicy(input)
  metadataDatabase().transaction((tx) => {
    tx.run('DELETE FROM meta WHERE key = ?', `retention:${projectId}`)
    tx.run('INSERT INTO meta (key, value) VALUES (?, ?)', `retention:${projectId}`, JSON.stringify(policy))
  })
  return policy
}

interface Version {
  id: string
  collection_id: string
  seq: number
  saved_at: number
  size_bytes: number
}

function versionsOf(projectId: string): { rows: Version[]; approved: Set<string> } {
  return metadataDatabase().transaction((tx) => ({
    rows: tx.all<Version>('SELECT id, collection_id, seq, saved_at, size_bytes FROM revisions WHERE project_id = ?', projectId),
    approved: new Set(
      tx
        .all<{ snapshot: string }>("SELECT snapshot FROM review_records WHERE project_id = ? AND decision = 'approve'", projectId)
        .map(({ snapshot }) => JSON.parse(snapshot) as { collectionId: string; revision: number })
        .map((snapshot) => `${snapshot.collectionId}#${snapshot.revision}`)
    ),
  }))
}

/** Records that retention, of the project or of the library, must not remove, with the reason. */
export function protectedRecords(projectId: string): Map<string, 'latest version' | 'approved evidence'> {
  const { rows, approved } = versionsOf(projectId)
  const latest = new Map<string, number>()
  for (const row of rows) latest.set(row.collection_id, Math.max(row.seq, latest.get(row.collection_id) ?? 0))
  const kept = new Map<string, 'latest version' | 'approved evidence'>()
  for (const row of rows) {
    if (approved.has(`${row.collection_id}#${row.seq}`)) kept.set(row.id.toLowerCase(), 'approved evidence')
    else if (latest.get(row.collection_id) === row.seq) kept.set(row.id.toLowerCase(), 'latest version')
  }
  return kept
}

export function planRetention(projectId: string, now: number = Date.now(), policy = getRetentionPolicy(projectId)): RetentionPlan {
  // A kind without a limit has a cutoff before every record.
  const cutoff = (days: number | null) => (days === null ? -1 : now - days * DAY)
  const ids = (sql: string, ...params: (string | number)[]) =>
    metadataDatabase().transaction((tx) => tx.all<{ id: string }>(sql, ...params).map((row) => row.id))
  const scans = ids('SELECT id FROM ci_scans WHERE project_id = ? AND received_at < ? ORDER BY id', projectId, cutoff(policy.scanDays))
  const deliveries = ids(
    "SELECT id FROM outbox WHERE project_id = ? AND state IN ('delivered', 'dead') AND updated_at < ? ORDER BY id",
    projectId,
    cutoff(policy.deliveryDays)
  )
  const { rows } = versionsOf(projectId)
  const kept = protectedRecords(projectId)
  const old = rows.filter((row) => row.saved_at < cutoff(policy.versionDays))
  const versions = old.filter((row) => !kept.has(row.id.toLowerCase())).map((row) => row.id)
  versions.sort()
  const doomed = new Set(versions)
  const count = (table: string) => ids(`SELECT id FROM ${table} WHERE project_id = ?`, projectId).length
  return {
    policy,
    scans,
    versions,
    deliveries,
    protected: old.flatMap((row) => {
      const reason = kept.get(row.id.toLowerCase())
      return reason ? [{ id: row.id, reason }] : []
    }),
    remaining: {
      scans: count('ci_scans') - scans.length,
      versions: rows.length - versions.length,
      deliveries: count('outbox') - deliveries.length,
      versionBytes: rows.filter((row) => !doomed.has(row.id)).reduce((sum, row) => sum + row.size_bytes, 0),
    },
    digest: createHash('sha256')
      .update(JSON.stringify([policy, scans, versions, deliveries]))
      .digest('hex'),
  }
}

/** Removes exactly what was previewed. A plan that no longer matches is refused. */
export async function applyRetention(projectId: string, digest: unknown, now: number = Date.now()): Promise<RetentionPlan> {
  assertNotHeld(projectId)
  const plan = planRetention(projectId, now)
  if (digest !== plan.digest) throw new ProjectError(409, 'What would be removed has changed. Preview again.')
  metadataDatabase().transaction((tx) => {
    for (const id of plan.scans) tx.run('DELETE FROM ci_scans WHERE id = ? AND project_id = ?', id, projectId)
    for (const id of plan.deliveries) tx.run('DELETE FROM outbox WHERE id = ? AND project_id = ?', id, projectId)
  })
  await withLibraryScope(projectId, async () => {
    const stored = new Set((await listCollections()).map((item) => item.id.toLowerCase()))
    for (const id of plan.versions) {
      if (stored.has(id.toLowerCase())) await deleteCollection(id)
      forgetRevision(projectId, id)
    }
  })
  return plan
}
