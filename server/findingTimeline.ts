import { openField } from './fieldCrypto'
import { describeOwner, sortTimeline, type TimelineEntry } from '../src/lib/findingTimeline'
import { ProjectError, metadataDatabase } from './projectStore'

const MAX_ENTRIES = 500

/**
 * Builds the timeline of one occurrence from what the server already keeps: the revisions that first showed and later
 * stopped showing it, every status change, every assignment and every note. Scoped to the project of the caller.
 */
export function findingTimeline(projectId: string, recordId: string, workflow: string): TimelineEntry[] {
  return metadataDatabase().transaction((tx) => {
    const own = tx.get<{ collection_id: string }>(
      'SELECT collection_id FROM revisions WHERE id = ? AND project_id = ?',
      recordId,
      projectId
    )
    if (!own) throw new ProjectError(404, 'Collection not found')
    const occurrence = tx.get<{ first_revision: number; resolved_revision: number | null }>(
      'SELECT first_revision, resolved_revision FROM finding_occurrences WHERE workflow_id = ? AND project_id = ? AND collection_id = ?',
      workflow,
      projectId,
      own.collection_id
    )
    if (!occurrence) throw new ProjectError(404, 'Occurrence not found')
    const entries: TimelineEntry[] = []
    const revisionTime = (seq: number) =>
      tx.get<{ saved_at: number }>('SELECT saved_at FROM revisions WHERE collection_id = ? AND seq = ?', own.collection_id, seq)?.saved_at

    const firstAt = revisionTime(occurrence.first_revision)
    if (firstAt !== undefined)
      entries.push({
        at: firstAt,
        kind: 'observation',
        type: 'first_seen',
        actor: 'scan',
        summary: `First found in revision ${occurrence.first_revision}`,
        revision: occurrence.first_revision,
      })

    for (const row of tx.all<{ from_status: string; to_status: string; changed_at: number; changed_by: string; note: string | null }>(
      'SELECT * FROM finding_status_history WHERE workflow_id = ? ORDER BY seq',
      workflow
    )) {
      const byScan = row.changed_by === 'scan'
      const revision = byScan ? Number(/revision (\d+)/.exec(row.note ?? '')?.[1]) || undefined : undefined
      entries.push({
        at: row.changed_at,
        kind: byScan ? 'observation' : 'decision',
        type: byScan && row.to_status === 'verified_resolved' ? 'not_found' : 'status',
        actor: row.changed_by,
        summary: byScan
          ? row.to_status === 'verified_resolved'
            ? `Not found by the scan of revision ${revision ?? '?'}: verified resolved`
            : `Found again by the scan of revision ${revision ?? '?'}: reopened`
          : `Status ${row.from_status} to ${row.to_status}${row.note ? `: ${row.note}` : ''}`,
        ...(revision ? { revision } : {}),
      })
    }

    for (const row of tx.all<{
      owner_type: string | null
      owner_ref: string | null
      due_date: string | null
      changed_at: number
      changed_by: string
      reason: string | null
    }>('SELECT * FROM finding_assignment_history WHERE workflow_id = ? ORDER BY seq', workflow)) {
      const owner = row.owner_type && row.owner_ref ? { type: row.owner_type, ref: row.owner_ref } : null
      entries.push({
        at: row.changed_at,
        kind: 'decision',
        type: 'owner',
        actor: row.changed_by,
        summary: `Owner set to ${describeOwner(owner)}${row.due_date ? `, due ${row.due_date}` : ''}${row.reason ? ` (${row.reason})` : ''}`,
      })
    }

    for (const row of tx.all<{
      kind: string
      body: string | null
      url: string | null
      label: string | null
      author: string
      created_at: number
      removed_at: number | null
      removed_by: string | null
      id: string
    }>('SELECT * FROM finding_notes WHERE workflow_id = ? ORDER BY created_at', workflow)) {
      const type = row.kind === 'reference' ? 'reference' : row.kind === 'rationale' ? 'rationale' : 'note'
      entries.push({
        at: row.created_at,
        kind: 'decision',
        type,
        actor: row.author,
        summary:
          row.kind === 'reference'
            ? `Linked ${row.label ?? 'a tracker item'}`
            : `${row.kind === 'rationale' ? 'Rationale' : 'Note'}: ${row.body ? openField(row.body, 'finding_notes.body', row.id) : ''}`,
        ...(row.url ? { url: openField(row.url, 'finding_notes.url', row.id) } : {}),
      })
      if (row.removed_at !== null)
        entries.push({
          at: row.removed_at,
          kind: 'decision',
          type: 'note_removed',
          actor: row.removed_by ?? 'unknown',
          summary: `Removed a ${row.kind}`,
        })
    }
    return sortTimeline(entries).slice(0, MAX_ENTRIES)
  })
}
