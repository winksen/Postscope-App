import { randomUUID } from 'node:crypto'
import { isOverdue, ownerMatches, ownerState, type FindingOwner } from '../src/lib/findingOwner'
import { parseInboxQuery, type InboxQuery } from '../src/lib/inboxQuery'
import type { OccurrenceRecord } from '../src/lib/occurrenceReconcile'
import { RULES } from '../src/lib/rules'
import { ProjectError, metadataDatabase } from './projectStore'

export interface InboxItem extends OccurrenceRecord {
  collectionId: string
  collectionName: string
  /** Latest revision record of the collection, for follow-up calls. */
  recordId: string
  severity: string
  ownerState: string
  overdue: boolean
  isNew: boolean
}

interface JoinedRow {
  workflow_id: string
  collection_id: string
  fingerprint: string
  rule_id: string
  request_id: string | null
  location: string | null
  first_revision: number
  last_revision: number
  present: number
  resolved_revision: number | null
  status: string
  owner_type: string | null
  owner_ref: string | null
  due_date: string | null
  source_path: string | null
  owner_source: string
  collection_name: string | null
  latest_seq: number
  latest_id: string | null
}

const MAX_LIMIT = 200

/**
 * Runs an inbox query for one caller inside one project. The server applies the filters; the client never decides
 * what it may see. Resolved occurrences are left out unless the status filter asks for them.
 */
export function runInbox(
  projectId: string,
  query: InboxQuery,
  who: { subject: string; groups: readonly string[] },
  members: readonly { subject?: string; group?: string }[],
  paging: { limit?: number; offset?: number } = {},
  now: Date = new Date()
): { items: InboxItem[]; total: number } {
  const rows = metadataDatabase().transaction((tx) =>
    tx.all<JoinedRow>(
      `SELECT o.*, c.name AS collection_name,
              (SELECT MAX(seq) FROM revisions r WHERE r.collection_id = o.collection_id AND r.project_id = o.project_id) AS latest_seq,
              (SELECT id FROM revisions r WHERE r.collection_id = o.collection_id AND r.project_id = o.project_id ORDER BY seq DESC LIMIT 1) AS latest_id
       FROM finding_occurrences o LEFT JOIN collections c ON c.id = o.collection_id
       WHERE o.project_id = ? AND o.present = 1 ${query.collection ? 'AND o.collection_id = ?' : ''}
       ORDER BY o.due_date IS NULL, o.due_date, o.rule_id, o.workflow_id LIMIT 5000`,
      ...(query.collection ? [projectId, query.collection] : [projectId])
    )
  )
  const wanted = query.status ?? ['open', 'in_progress', 'accepted_risk']
  const matches: InboxItem[] = []
  for (const row of rows) {
    const owner: FindingOwner | undefined =
      row.owner_type === 'user' && row.owner_ref
        ? { type: 'user', subject: row.owner_ref }
        : row.owner_type === 'group' && row.owner_ref
          ? { type: 'group', group: row.owner_ref }
          : undefined
    const severity = (RULES as Record<string, { severity: string } | undefined>)[row.rule_id]?.severity ?? 'info'
    const state = ownerState(owner, members)
    const overdue = isOverdue(row.due_date ?? undefined, row.status, now)
    const isNew = row.first_revision === row.latest_seq
    if (!(wanted as string[]).includes(row.status)) continue
    if (query.severity && !query.severity.includes(severity as never)) continue
    if (query.rule && !query.rule.includes(row.rule_id)) continue
    if (query.owner === 'none' && owner && state === 'active') continue
    if (query.owner === 'me' && !ownerMatches(owner, who)) continue
    if (query.owner && typeof query.owner === 'object') {
      const wantedOwner = query.owner
      const same =
        'subject' in wantedOwner
          ? owner?.type === 'user' && owner.subject === wantedOwner.subject
          : owner?.type === 'group' && owner.group === wantedOwner.group
      if (!same) continue
    }
    if (query.preset === 'new' && !isNew) continue
    if (query.preset === 'unowned' && owner && state === 'active') continue
    if (query.preset === 'overdue' && !overdue) continue
    matches.push({
      workflowId: row.workflow_id,
      fingerprint: row.fingerprint,
      ruleId: row.rule_id,
      ...(row.request_id ? { requestId: row.request_id } : {}),
      ...(row.location ? { location: row.location } : {}),
      firstRevision: row.first_revision,
      lastRevision: row.last_revision,
      present: true,
      status: row.status as OccurrenceRecord['status'],
      ...(owner ? { owner } : {}),
      ...(row.due_date ? { dueDate: row.due_date } : {}),
      collectionId: row.collection_id,
      collectionName: row.collection_name ?? '',
      recordId: row.latest_id ?? '',
      severity,
      ownerState: state,
      overdue,
      isNew,
    })
  }
  const limit = Math.min(Math.max(paging.limit ?? 50, 1), MAX_LIMIT)
  const offset = Math.max(paging.offset ?? 0, 0)
  return { items: matches.slice(offset, offset + limit), total: matches.length }
}

export interface SavedView {
  id: string
  name: string
  query: InboxQuery
  shared: boolean
  createdBy: string
  createdAt: number
}

interface ViewRow {
  id: string
  name: string
  query: string
  shared: number
  created_by: string
  created_at: number
}

const toView = (row: ViewRow): SavedView => ({
  id: row.id,
  name: row.name,
  query: JSON.parse(row.query) as InboxQuery,
  shared: row.shared === 1,
  createdBy: row.created_by,
  createdAt: row.created_at,
})

/** The caller's own views and the project's shared ones. */
export function listViews(projectId: string, actorId: string): SavedView[] {
  return metadataDatabase()
    .transaction((tx) =>
      tx.all<ViewRow>(
        'SELECT * FROM saved_views WHERE project_id = ? AND (shared = 1 OR created_by = ?) ORDER BY name LIMIT 100',
        projectId,
        actorId
      )
    )
    .map(toView)
}

export function getView(projectId: string, id: string, actorId: string): SavedView | null {
  const row = metadataDatabase().transaction((tx) =>
    tx.get<ViewRow>('SELECT * FROM saved_views WHERE id = ? AND project_id = ? AND (shared = 1 OR created_by = ?)', id, projectId, actorId)
  )
  return row ? toView(row) : null
}

export function createView(projectId: string, actorId: string, input: { name?: unknown; query?: unknown; shared?: unknown }): SavedView {
  const name = typeof input.name === 'string' ? input.name.trim() : ''
  if (!name || name.length > 80) throw new ProjectError(400, 'A view needs a name of up to 80 characters.')
  let query: InboxQuery
  try {
    query = parseInboxQuery(input.query)
  } catch (error) {
    throw new ProjectError(400, error instanceof Error ? error.message : 'The query is not valid.')
  }
  return metadataDatabase().transaction((tx) => {
    if ((tx.get<{ n: number }>('SELECT COUNT(*) AS n FROM saved_views WHERE project_id = ?', projectId)?.n ?? 0) >= 200)
      throw new ProjectError(400, 'This project has too many saved views.')
    const view: SavedView = { id: randomUUID(), name, query, shared: input.shared === true, createdBy: actorId, createdAt: Date.now() }
    tx.run(
      'INSERT INTO saved_views (id, project_id, name, query, shared, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      view.id,
      projectId,
      name,
      JSON.stringify(query),
      view.shared ? 1 : 0,
      actorId,
      view.createdAt
    )
    return view
  })
}

export function deleteView(projectId: string, id: string, actorId: string, isAdmin: boolean): boolean {
  return metadataDatabase().transaction((tx) => {
    const row = tx.get<ViewRow>('SELECT * FROM saved_views WHERE id = ? AND project_id = ?', id, projectId)
    if (!row) return false
    if (row.created_by !== actorId && !isAdmin) throw new ProjectError(403, 'Only the author or an administrator can delete this view.')
    tx.run('DELETE FROM saved_views WHERE id = ?', id)
    return true
  })
}
