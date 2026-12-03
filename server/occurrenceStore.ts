import {
  workflowId,
  reconcileOccurrences,
  type OccurrenceRecord,
  type ReconcileSummary,
  type SeenOccurrence,
} from '../src/lib/occurrenceReconcile'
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
    return { fingerprint: entry.fingerprint, ruleId: entry.ruleId, requestId: entry.requestId, location: entry.location }
  })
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
        `INSERT INTO finding_occurrences (workflow_id, project_id, collection_id, fingerprint, rule_id, request_id, location, first_revision, last_revision, present, resolved_revision, alias_of, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(workflow_id) DO UPDATE SET last_revision = excluded.last_revision, present = excluded.present, resolved_revision = excluded.resolved_revision, request_id = excluded.request_id, location = excluded.location, updated_at = excluded.updated_at`,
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
        now
      )
    }
    return { collectionId: own.collection_id, revision: own.seq, summary, occurrences: records }
  })
}
