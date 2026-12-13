import { rm } from 'node:fs/promises'
import path from 'node:path'
import { getCollection, listCollections, resetLibraryCache, withLibraryScope } from './libraryStore'
import { openField } from './fieldCrypto'
import { getProjectPolicy } from './projectPolicy'
import { ProjectError, membersOf, metadataDatabase, resetProjectStore } from './projectStore'
import { env, getLibraryDir } from './runtimeConfig'
import { listExceptions } from './exceptionStore'

/**
 * Export and staged deletion of one project. Deletion is asked for, can be cancelled during a grace period and is then
 * carried out by an administrator. It removes what the running service holds. It does not erase backups or copies of
 * the disk, and the receipt says so. A project the operator lists in `PROJECT_LEGAL_HOLD` cannot be deleted.
 */
export interface DeletionState {
  requestedAt: number
  requestedBy: string
  /** The earliest time the project can be purged. */
  purgeAfter: number
}

export interface DeletionReceipt {
  projectId: string
  purgedAt: number
  removed: Record<string, number>
  backups: string
}

const DAY = 86_400_000
const whole = (value: string | undefined, fallback: number) => (value && /^\d{1,4}$/.test(value.trim()) ? Number(value) : fallback)

export const graceDays = () => whole(env('PROJECT_DELETION_GRACE_DAYS'), 7)

export function onLegalHold(projectId: string): boolean {
  return (env('PROJECT_LEGAL_HOLD') ?? '').split(',').some((id) => id.trim() === projectId)
}

export function assertNotHeld(projectId: string): void {
  if (onLegalHold(projectId)) throw new ProjectError(409, 'The operator has placed this project on hold. Nothing was removed.')
}

const key = (projectId: string) => `deletion:${projectId}`

export function deletionState(projectId: string): DeletionState | null {
  const row = metadataDatabase().transaction((tx) => tx.get<{ value: string }>('SELECT value FROM meta WHERE key = ?', key(projectId)))
  return row ? (JSON.parse(row.value) as DeletionState) : null
}

export function requestDeletion(projectId: string, by: string, now: number = Date.now()): DeletionState {
  assertNotHeld(projectId)
  const existing = deletionState(projectId)
  if (existing) return existing
  const state = { requestedAt: now, requestedBy: by, purgeAfter: now + graceDays() * DAY }
  metadataDatabase().transaction((tx) => {
    tx.run('INSERT INTO meta (key, value) VALUES (?, ?)', key(projectId), JSON.stringify(state))
  })
  return state
}

export function cancelDeletion(projectId: string): void {
  metadataDatabase().transaction((tx) => {
    tx.run('DELETE FROM meta WHERE key = ?', key(projectId))
  })
}

/** Everything a project holds that a person put there. Secrets, keys and token hashes are not part of it. */
export async function exportProject(projectId: string, now: number = Date.now()) {
  const collections = await withLibraryScope(projectId, async () =>
    Promise.all((await listCollections()).map((item) => getCollection(item.id)))
  )
  const rows = metadataDatabase().transaction((tx) => ({
    revisions: tx.all('SELECT * FROM revisions WHERE project_id = ?', projectId),
    occurrences: tx.all('SELECT * FROM finding_occurrences WHERE project_id = ?', projectId),
    reviews: tx.all('SELECT * FROM review_records WHERE project_id = ?', projectId),
    scans: tx.all<{ id: string; findings: string }>('SELECT * FROM ci_scans WHERE project_id = ?', projectId),
  }))
  return {
    format: 'postscope-project-export',
    version: 1,
    projectId,
    exportedAt: new Date(now).toISOString(),
    members: (await membersOf(projectId)).map((member) => ({ subject: member.subject, group: member.group, role: member.role })),
    policy: getProjectPolicy(projectId) ?? null,
    exceptions: listExceptions(projectId),
    revisions: rows.revisions,
    findings: rows.occurrences,
    reviews: rows.reviews,
    ciScans: rows.scans.map((scan) => ({ ...scan, findings: JSON.parse(openField(scan.findings, 'ci_scans.findings', scan.id)) })),
    collections: collections.filter(Boolean),
  }
}

export async function purgeProject(projectId: string, now: number = Date.now()): Promise<DeletionReceipt> {
  assertNotHeld(projectId)
  const state = deletionState(projectId)
  if (!state) throw new ProjectError(409, 'Ask for deletion first.')
  if (now < state.purgeAfter)
    throw new ProjectError(409, `The grace period ends on ${new Date(state.purgeAfter).toISOString().slice(0, 10)}.`)
  const removed: Record<string, number> = {}
  // The files go first: if this fails, the metadata is still there and the purge can be run again.
  await rm(path.join(getLibraryDir(), 'projects', projectId), { recursive: true, force: true })
  resetLibraryCache()
  metadataDatabase().transaction((tx) => {
    const tables = tx
      .all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .map((row) => row.name)
      .filter((name) => tx.all<{ name: string }>(`PRAGMA table_info(${name})`).some((column) => column.name === 'project_id'))
    // Counted before anything is deleted: removing a parent row takes its children with it.
    for (const table of tables) {
      const count = tx.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE project_id = ?`, projectId)?.n ?? 0
      if (count) removed[table] = count
    }
    for (const table of tables) tx.run(`DELETE FROM ${table} WHERE project_id = ?`, projectId)
    tx.run('DELETE FROM projects WHERE id = ?', projectId)
    for (const prefix of ['deletion', 'retention']) tx.run('DELETE FROM meta WHERE key = ?', `${prefix}:${projectId}`)
  })
  // Drops the cached project and member list.
  resetProjectStore()
  const days = whole(env('BACKUP_RETENTION_DAYS'), 0)
  return {
    projectId,
    purgedAt: now,
    removed,
    backups: days
      ? `Backups made before now may still hold this project until ${new Date(now + days * DAY).toISOString().slice(0, 10)}, when the operator's ${days} day backup retention ends.`
      : 'Backups made before now may still hold this project. No backup retention period is configured, so ask the operator when they are destroyed.',
  }
}
