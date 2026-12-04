import {
  workflowId,
  reconcileOccurrences,
  type OccurrenceRecord,
  type ReconcileSummary,
  type SeenOccurrence,
} from '../src/lib/occurrenceReconcile'
import {
  canTransition,
  countsForSecurity,
  FINDING_STATUSES,
  isFindingStatus,
  statusAfterScan,
  type FindingStatus,
} from '../src/lib/findingLifecycle'
import { isMember, type FindingOwner, type MemberRef } from '../src/lib/findingOwner'
import { previewOwnership, type OwnershipPreview, type OwnershipRule } from '../src/lib/ownershipRules'
import { RULES } from '../src/lib/rules'
import { ProjectError, metadataDatabase } from './projectStore'

const MAX_OCCURRENCES = 5000

interface Row {
  workflow_id: string
  fingerprint: string
  rule_id: string
  request_id: string | null
  location: string | null
  first_revision: number
  last_revision: number
  present: number
  resolved_revision: number | null
  alias_of: string | null
  status: string
  owner_type: string | null
  owner_ref: string | null
  due_date: string | null
  source_path: string | null
  owner_source: string
}

const toRecord = (row: Row): OccurrenceRecord => ({
  workflowId: row.workflow_id,
  fingerprint: row.fingerprint,
  ruleId: row.rule_id,
  ...(row.request_id ? { requestId: row.request_id } : {}),
  ...(row.location ? { location: row.location } : {}),
  firstRevision: row.first_revision,
  lastRevision: row.last_revision,
  present: row.present === 1,
  ...(row.resolved_revision !== null ? { resolvedRevision: row.resolved_revision } : {}),
  ...(row.alias_of ? { aliasOf: row.alias_of } : {}),
  status: isFindingStatus(row.status) ? row.status : 'open',
  ...(row.owner_type === 'user' && row.owner_ref ? { owner: { type: 'user' as const, subject: row.owner_ref } } : {}),
  ...(row.owner_type === 'group' && row.owner_ref ? { owner: { type: 'group' as const, group: row.owner_ref } } : {}),
  ...(row.due_date ? { dueDate: row.due_date } : {}),
  ...(row.source_path ? { path: JSON.parse(row.source_path) as string[] } : {}),
  ownerSource: row.owner_source === 'rule' ? ('rule' as const) : ('manual' as const),
})

/** Validates what a client sends. Only fingerprints, rule ids, request ids and locations are accepted; there is no field for a value. */
export function parseSeenOccurrences(input: unknown): SeenOccurrence[] {
  if (!Array.isArray(input)) throw new ProjectError(400, 'occurrences must be a list.')
  if (input.length > MAX_OCCURRENCES) throw new ProjectError(400, `At most ${MAX_OCCURRENCES} occurrences can be reconciled at once.`)
  return input.map((item, index) => {
    const entry = item as Partial<SeenOccurrence> | null
    if (!entry || typeof entry.fingerprint !== 'string' || !/^[0-9a-f]{64}$/.test(entry.fingerprint))
      throw new ProjectError(400, `occurrences[${index}].fingerprint must be a 64 character hex digest.`)
    if (typeof entry.ruleId !== 'string' || !Object.hasOwn(RULES, entry.ruleId))
      throw new ProjectError(400, `occurrences[${index}].ruleId is not a known rule.`)
    for (const [key, max] of [
      ['requestId', 128],
      ['location', 256],
    ] as const) {
      const value = entry[key]
      if (value !== undefined && (typeof value !== 'string' || value.length > max))
        throw new ProjectError(400, `occurrences[${index}].${key} is not valid.`)
    }
    const path = entry.path
    if (
      path !== undefined &&
      (!Array.isArray(path) ||
        path.length < 2 ||
        path.length > 20 ||
        path.some((part) => typeof part !== 'string' || part.length === 0 || part.length > 120))
    )
      throw new ProjectError(400, `occurrences[${index}].path must be the collection, folder and request names (2 to 20 short names).`)
    return {
      fingerprint: entry.fingerprint,
      ruleId: entry.ruleId,
      requestId: entry.requestId,
      location: entry.location,
      ...(path ? { path } : {}),
    }
  })
}

export type TxLike = Parameters<Parameters<ReturnType<typeof metadataDatabase>['transaction']>[0]>[0]

export function writeStatus(
  tx: TxLike,
  workflow: string,
  from: FindingStatus,
  to: FindingStatus,
  by: string,
  note: string | null,
  now: number
): void {
  const seq =
    (tx.get<{ n: number }>('SELECT COALESCE(MAX(seq), 0) AS n FROM finding_status_history WHERE workflow_id = ?', workflow)?.n ?? 0) + 1
  tx.run(
    'UPDATE finding_occurrences SET status = ?, status_updated_at = ?, status_updated_by = ? WHERE workflow_id = ?',
    to,
    now,
    by,
    workflow
  )
  tx.run(
    'INSERT INTO finding_status_history (workflow_id, seq, from_status, to_status, changed_at, changed_by, note) VALUES (?, ?, ?, ?, ?, ?, ?)',
    workflow,
    seq,
    from,
    to,
    now,
    by,
    note
  )
}

export interface OccurrenceCounts {
  /** Occurrences the latest scan still finds. Every one counts for security, whatever its human status. */
  present: number
  byStatus: Record<FindingStatus, number>
}

export function occurrenceCounts(records: readonly OccurrenceRecord[]): OccurrenceCounts {
  const byStatus = Object.fromEntries(FINDING_STATUSES.map((status) => [status, 0])) as Record<FindingStatus, number>
  let present = 0
  for (const record of records) {
    byStatus[record.status ?? 'open'] += 1
    if (countsForSecurity(record.present)) present += 1
  }
  return { present, byStatus }
}

export function statusHistory(projectId: string, workflow: string) {
  return metadataDatabase().transaction((tx) =>
    tx
      .all<{ seq: number; from_status: string; to_status: string; changed_at: number; changed_by: string; note: string | null }>(
        `SELECT h.* FROM finding_status_history h JOIN finding_occurrences o ON o.workflow_id = h.workflow_id
         WHERE h.workflow_id = ? AND o.project_id = ? ORDER BY h.seq`,
        workflow,
        projectId
      )
      .map((row) => ({
        seq: row.seq,
        from: row.from_status,
        to: row.to_status,
        at: row.changed_at,
        by: row.changed_by,
        note: row.note ?? undefined,
      }))
  )
}

/** A person changes the status. Only the transitions in findingLifecycle.ts are allowed, and `expected` guards against a concurrent change. */
export function setOccurrenceStatus(
  projectId: string,
  recordId: string,
  workflow: string,
  to: unknown,
  by: string,
  note?: unknown,
  expected?: unknown
): OccurrenceRecord {
  if (!isFindingStatus(to)) throw new ProjectError(400, `status must be one of ${FINDING_STATUSES.join(', ')}.`)
  if (note !== undefined && (typeof note !== 'string' || note.length > 500))
    throw new ProjectError(400, 'note must be text of at most 500 characters.')
  return metadataDatabase().transaction((tx) => {
    const own = tx.get<{ collection_id: string }>(
      'SELECT collection_id FROM revisions WHERE id = ? AND project_id = ?',
      recordId,
      projectId
    )
    if (!own) throw new ProjectError(404, 'Collection not found')
    const row = tx.get<Row>(
      'SELECT * FROM finding_occurrences WHERE workflow_id = ? AND project_id = ? AND collection_id = ?',
      workflow,
      projectId,
      own.collection_id
    )
    if (!row) throw new ProjectError(404, 'Occurrence not found')
    const from = isFindingStatus(row.status) ? row.status : 'open'
    if (expected !== undefined && expected !== from) throw new ProjectError(409, `The status is now ${from}; reload and try again.`)
    if (from === to) return toRecord(row)
    // Risk acceptance is granted only by an approved exception and ended only by revoking it, never by a status call.
    if (to === 'accepted_risk') throw new ProjectError(400, 'Accepting a risk needs an approved exception request.')
    if (from === 'accepted_risk') throw new ProjectError(400, 'This risk was accepted by an exception; revoke the exception to reopen it.')
    if (!canTransition(from, to)) throw new ProjectError(400, `A finding cannot move from ${from} to ${to}.`)
    writeStatus(tx, workflow, from, to, by, typeof note === 'string' ? note : null, Date.now())
    return toRecord(tx.get<Row>('SELECT * FROM finding_occurrences WHERE workflow_id = ?', workflow) as Row)
  })
}

export function assignmentHistory(projectId: string, workflow: string) {
  return metadataDatabase().transaction((tx) =>
    tx
      .all<{
        seq: number
        owner_type: string | null
        owner_ref: string | null
        due_date: string | null
        changed_at: number
        changed_by: string
        reason: string | null
      }>(
        `SELECT h.* FROM finding_assignment_history h JOIN finding_occurrences o ON o.workflow_id = h.workflow_id
         WHERE h.workflow_id = ? AND o.project_id = ? ORDER BY h.seq`,
        workflow,
        projectId
      )
      .map((row) => ({
        seq: row.seq,
        owner:
          row.owner_type && row.owner_ref
            ? row.owner_type === 'group'
              ? { type: 'group', group: row.owner_ref }
              : { type: 'user', subject: row.owner_ref }
            : null,
        dueDate: row.due_date ?? undefined,
        at: row.changed_at,
        by: row.changed_by,
        reason: row.reason ?? undefined,
      }))
  )
}

/**
 * Sets the owner and the due date. The caller has already checked that the owner is a project member. `undefined` keeps
 * the current value, `null` clears it. Every change is recorded with who made it.
 */
export function assignOccurrence(
  projectId: string,
  recordId: string,
  workflow: string,
  change: { owner?: FindingOwner | null; dueDate?: string | null; reason?: string; source?: 'manual' | 'rule' },
  by: string
): OccurrenceRecord {
  return metadataDatabase().transaction((tx) => {
    const own = tx.get<{ collection_id: string }>(
      'SELECT collection_id FROM revisions WHERE id = ? AND project_id = ?',
      recordId,
      projectId
    )
    if (!own) throw new ProjectError(404, 'Collection not found')
    const row = tx.get<Row>(
      'SELECT * FROM finding_occurrences WHERE workflow_id = ? AND project_id = ? AND collection_id = ?',
      workflow,
      projectId,
      own.collection_id
    )
    if (!row) throw new ProjectError(404, 'Occurrence not found')
    const ownerType = change.owner === undefined ? row.owner_type : change.owner ? change.owner.type : null
    const ownerRef =
      change.owner === undefined
        ? row.owner_ref
        : change.owner
          ? change.owner.type === 'group'
            ? change.owner.group
            : change.owner.subject
          : null
    const due = change.dueDate === undefined ? row.due_date : change.dueDate
    if (ownerType === row.owner_type && ownerRef === row.owner_ref && due === row.due_date) return toRecord(row)
    const seq =
      (tx.get<{ n: number }>('SELECT COALESCE(MAX(seq), 0) AS n FROM finding_assignment_history WHERE workflow_id = ?', workflow)?.n ?? 0) +
      1
    const now = Date.now()
    tx.run(
      'UPDATE finding_occurrences SET owner_type = ?, owner_ref = ?, due_date = ?, owner_source = ?, updated_at = ? WHERE workflow_id = ?',
      ownerType,
      ownerRef,
      due,
      change.source ?? 'manual',
      now,
      workflow
    )
    tx.run(
      'INSERT INTO finding_assignment_history (workflow_id, seq, owner_type, owner_ref, due_date, changed_at, changed_by, reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      workflow,
      seq,
      ownerType,
      ownerRef,
      due,
      now,
      by,
      change.reason ?? null
    )
    return toRecord(tx.get<Row>('SELECT * FROM finding_occurrences WHERE workflow_id = ?', workflow) as Row)
  })
}

/** Work assigned to a person or one of their teams, across the collections of a project. */
export function assignedTo(projectId: string, who: { subject: string; groups: readonly string[] }) {
  const refs = [['user', who.subject.trim().toLowerCase()], ...who.groups.map((group) => ['group', group])]
  return metadataDatabase().transaction((tx) => {
    const found: Array<OccurrenceRecord & { collectionId: string; collectionName: string; recordId: string }> = []
    for (const [type, ref] of refs) {
      const rows = tx.all<Row & { collection_id: string }>(
        'SELECT * FROM finding_occurrences WHERE project_id = ? AND owner_type = ? AND owner_ref = ? AND status != ? ORDER BY due_date IS NULL, due_date, rule_id LIMIT 500',
        projectId,
        type,
        ref,
        'verified_resolved'
      )
      for (const row of rows) {
        const latest = tx.get<{ id: string }>(
          'SELECT id FROM revisions WHERE collection_id = ? AND project_id = ? ORDER BY seq DESC LIMIT 1',
          row.collection_id,
          projectId
        )
        const name = tx.get<{ name: string }>('SELECT name FROM collections WHERE id = ?', row.collection_id)?.name ?? ''
        found.push({ ...toRecord(row), collectionId: row.collection_id, collectionName: name, recordId: latest?.id ?? '' })
      }
    }
    return found
  })
}

export interface StoredRules {
  version: number
  rules: OwnershipRule[]
  updatedAt: number
  updatedBy: string
}

export function getOwnershipRules(projectId: string): StoredRules {
  const row = metadataDatabase().transaction((tx) =>
    tx.get<{ version: number; document: string; updated_at: number; updated_by: string }>(
      'SELECT * FROM ownership_rules WHERE project_id = ?',
      projectId
    )
  )
  return row
    ? { version: row.version, rules: JSON.parse(row.document) as OwnershipRule[], updatedAt: row.updated_at, updatedBy: row.updated_by }
    : { version: 0, rules: [], updatedAt: 0, updatedBy: '' }
}

export function setOwnershipRules(projectId: string, rules: OwnershipRule[], by: string, expectedVersion?: number): StoredRules {
  return metadataDatabase().transaction((tx) => {
    const current = tx.get<{ version: number }>('SELECT version FROM ownership_rules WHERE project_id = ?', projectId)?.version ?? 0
    if (expectedVersion !== undefined && expectedVersion !== current)
      throw new ProjectError(409, `The rules are now at version ${current}; reload and try again.`)
    const now = Date.now()
    tx.run(
      'INSERT INTO ownership_rules (project_id, version, document, updated_at, updated_by) VALUES (?, ?, ?, ?, ?) ON CONFLICT(project_id) DO UPDATE SET version = excluded.version, document = excluded.document, updated_at = excluded.updated_at, updated_by = excluded.updated_by',
      projectId,
      current + 1,
      JSON.stringify(rules),
      now,
      by
    )
    return { version: current + 1, rules, updatedAt: now, updatedBy: by }
  })
}

/** Occurrences that still need an owner decision: everything the latest scans found, across the project. */
function openOccurrences(projectId: string): OccurrenceRecord[] {
  return metadataDatabase()
    .transaction((tx) =>
      tx.all<Row>(
        "SELECT * FROM finding_occurrences WHERE project_id = ? AND present = 1 AND status != 'verified_resolved' ORDER BY workflow_id LIMIT 5000",
        projectId
      )
    )
    .map(toRecord)
}

export function previewProjectOwnership(projectId: string, rules: OwnershipRule[]): OwnershipPreview {
  return previewOwnership(
    rules,
    openOccurrences(projectId).map((item) => ({
      workflowId: item.workflowId,
      path: item.path,
      current: item.owner,
      currentSource: item.ownerSource,
    }))
  )
}

/** Applies the rules to the owners the preview would change. Manual assignments are never touched. Returns the preview that was applied. */
export function applyProjectOwnership(
  projectId: string,
  rules: OwnershipRule[],
  members: readonly MemberRef[],
  by: string
): OwnershipPreview & { skippedNotMembers: string[] } {
  const preview = previewProjectOwnership(projectId, rules)
  const skippedNotMembers: string[] = []
  for (const change of preview.changes) {
    if (!isMember(change.to, members)) {
      skippedNotMembers.push(change.workflowId)
      continue
    }
    const recordId = metadataDatabase().transaction(
      (tx) =>
        tx.get<{ id: string }>(
          'SELECT id FROM revisions WHERE collection_id = (SELECT collection_id FROM finding_occurrences WHERE workflow_id = ?) AND project_id = ? ORDER BY seq DESC LIMIT 1',
          change.workflowId,
          projectId
        )?.id
    )
    if (recordId)
      assignOccurrence(projectId, recordId, change.workflowId, { owner: change.to, reason: `rule ${change.rule}`, source: 'rule' }, by)
  }
  return { ...preview, skippedNotMembers }
}

export function listOccurrences(projectId: string, collectionId: string): OccurrenceRecord[] {
  return metadataDatabase()
    .transaction((tx) =>
      tx.all<Row>(
        'SELECT * FROM finding_occurrences WHERE project_id = ? AND collection_id = ? ORDER BY rule_id, request_id, location, workflow_id',
        projectId,
        collectionId
      )
    )
    .map(toRecord)
}

/**
 * Reconciles one scan of a revision with the stored occurrences of its logical collection. A revision older than one
 * that was already reconciled is refused, so an out of order upload cannot reopen what a later scan resolved.
 */
export function reconcileRevision(
  projectId: string,
  recordId: string,
  seen: SeenOccurrence[]
): { collectionId: string; revision: number; summary: ReconcileSummary; occurrences: OccurrenceRecord[] } {
  return metadataDatabase().transaction((tx) => {
    const own = tx.get<{ collection_id: string; seq: number }>(
      'SELECT collection_id, seq FROM revisions WHERE id = ? AND project_id = ?',
      recordId,
      projectId
    )
    if (!own) throw new ProjectError(404, 'Collection not found')
    const rows = tx.all<Row>('SELECT * FROM finding_occurrences WHERE project_id = ? AND collection_id = ?', projectId, own.collection_id)
    const previous = rows.map(toRecord)
    const newest = previous.reduce((max, record) => Math.max(max, record.lastRevision, record.resolvedRevision ?? 0), 0)
    if (own.seq < newest) throw new ProjectError(409, `Revision ${newest} was already reconciled; reconcile revisions in order.`)
    const { records, summary } = reconcileOccurrences(previous, seen, own.seq, (fingerprint) =>
      workflowId(projectId, own.collection_id, fingerprint)
    )
    const now = Date.now()
    for (const record of records) {
      tx.run(
        `INSERT INTO finding_occurrences (workflow_id, project_id, collection_id, fingerprint, rule_id, request_id, location, first_revision, last_revision, present, resolved_revision, alias_of, updated_at, source_path)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(workflow_id) DO UPDATE SET last_revision = excluded.last_revision, present = excluded.present, resolved_revision = excluded.resolved_revision, request_id = excluded.request_id, location = excluded.location, updated_at = excluded.updated_at, source_path = COALESCE(excluded.source_path, source_path)`,
        record.workflowId,
        projectId,
        own.collection_id,
        record.fingerprint,
        record.ruleId,
        record.requestId ?? null,
        record.location ?? null,
        record.firstRevision,
        record.lastRevision,
        record.present ? 1 : 0,
        record.resolvedRevision ?? null,
        record.aliasOf ?? null,
        now,
        record.path ? JSON.stringify(record.path) : null
      )
    }
    const before = new Map(previous.map((record) => [record.fingerprint, record]))
    // A covered finding that moved to another collection, folder or request needs a new review of its accepted risk.
    for (const item of seen) {
      const was = before.get(item.fingerprint)
      if (!was || !item.path || !was.path || JSON.stringify(was.path) === JSON.stringify(item.path)) continue
      const approved = tx.all<{ id: string }>(
        `SELECT e.id FROM finding_exceptions e JOIN finding_exception_scope s ON s.exception_id = e.id
         WHERE s.workflow_id = ? AND e.state = 'approved'`,
        was.workflowId
      )
      for (const { id } of approved) {
        for (const { workflow_id } of tx.all<{ workflow_id: string }>(
          'SELECT workflow_id FROM finding_exception_scope WHERE exception_id = ?',
          id
        )) {
          const status = tx.get<{ status: string }>('SELECT status FROM finding_occurrences WHERE workflow_id = ?', workflow_id)?.status
          if (status === 'accepted_risk')
            writeStatus(tx, workflow_id, 'accepted_risk', 'open', 'rereview', `exception ${id} needs re-review`, now)
        }
        tx.run("UPDATE finding_exceptions SET state = 'expired', decision_note = 'scope changed; re-review needed' WHERE id = ?", id)
      }
    }
    for (const record of records) {
      const was = before.get(record.fingerprint)
      if (!was) continue
      const next = statusAfterScan(was.status ?? 'open', was.present, record.present)
      if (next === (was.status ?? 'open')) continue
      writeStatus(tx, record.workflowId, was.status ?? 'open', next, 'scan', `revision ${own.seq}`, now)
      record.status = next
    }
    return {
      collectionId: own.collection_id,
      revision: own.seq,
      summary,
      occurrences: tx
        .all<Row>(
          'SELECT * FROM finding_occurrences WHERE project_id = ? AND collection_id = ? ORDER BY rule_id, request_id, location, workflow_id',
          projectId,
          own.collection_id
        )
        .map(toRecord),
    }
  })
}
