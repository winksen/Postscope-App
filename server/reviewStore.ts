import { randomUUID } from 'node:crypto'
import {
  digestOfFingerprints,
  reviewGate,
  snapshotDigest,
  staleReasons,
  type GateResult,
  type ReviewDecision,
  type ReviewRecordView,
  type ReviewSnapshot,
} from '../src/lib/reviewSnapshot'
import { rulesetDigest } from '../src/lib/provenance'
import { sha256Hex } from '../src/lib/sha256'
import { getProjectPolicy } from './projectPolicy'
import { ProjectError, metadataDatabase } from './projectStore'

interface Row {
  id: string
  decision: string
  snapshot: string
  snapshot_digest: string
  reviewer: string
  note: string | null
  created_at: number
}

export interface ReviewRecord extends ReviewRecordView {
  snapshotDigest: string
  note?: string
}

const toRecord = (row: Row): ReviewRecord => ({
  id: row.id,
  decision: row.decision as ReviewDecision,
  reviewer: row.reviewer,
  at: row.created_at,
  snapshot: JSON.parse(row.snapshot) as ReviewSnapshot,
  snapshotDigest: row.snapshot_digest,
  ...(row.note ? { note: row.note } : {}),
})

/** What a decision made now would be about: the newest revision of the logical collection, the active policy and the present occurrences. */
export function currentSnapshot(projectId: string, recordId: string): ReviewSnapshot {
  const base = metadataDatabase().transaction((tx) => {
    const own = tx.get<{ collection_id: string }>(
      'SELECT collection_id FROM revisions WHERE id = ? AND project_id = ?',
      recordId,
      projectId
    )
    if (!own) throw new ProjectError(404, 'Collection not found')
    const latest = tx.get<{ seq: number; content_hash: string; environments: string }>(
      'SELECT seq, content_hash, environments FROM revisions WHERE collection_id = ? AND project_id = ? ORDER BY seq DESC LIMIT 1',
      own.collection_id,
      projectId
    ) as { seq: number; content_hash: string; environments: string }
    const present = tx.all<{ fingerprint: string }>(
      'SELECT fingerprint FROM finding_occurrences WHERE project_id = ? AND collection_id = ? AND present = 1',
      projectId,
      own.collection_id
    )
    return { collectionId: own.collection_id, latest, present }
  })
  const policy = getProjectPolicy(projectId)
  return {
    collectionId: base.collectionId,
    revision: base.latest.seq,
    contentHash: base.latest.content_hash,
    environmentsDigest: sha256Hex(base.latest.environments).slice(0, 32),
    policyVersion: policy?.version ?? 0,
    policyDigest: policy?.digest ?? 'none',
    rulesetDigest: rulesetDigest().digest,
    findingsDigest: digestOfFingerprints(base.present.map((row) => row.fingerprint)),
  }
}

/** Appends a decision. The snapshot is taken here, on the server; a client cannot name what it approved. */
export function recordReview(
  projectId: string,
  recordId: string,
  decision: unknown,
  reviewer: string,
  noteInput: unknown,
  now: number = Date.now()
): ReviewRecord {
  if (decision !== 'approve' && decision !== 'reject') throw new ProjectError(400, 'decision must be approve or reject.')
  const note = typeof noteInput === 'string' && noteInput.trim() ? noteInput.trim().slice(0, 500) : undefined
  if (decision === 'reject' && !note) throw new ProjectError(400, 'A refusal needs a reason.')
  const snapshot = currentSnapshot(projectId, recordId)
  const id = randomUUID()
  metadataDatabase().transaction((tx) => {
    // Decisions are ordered by time; two in the same millisecond still have a definite order.
    const last =
      tx.get<{ at: number | null }>(
        'SELECT MAX(created_at) AS at FROM review_records WHERE project_id = ? AND collection_id = ?',
        projectId,
        snapshot.collectionId
      )?.at ?? 0
    now = Math.max(now, last + 1)
    tx.run(
      'INSERT INTO review_records (id, project_id, collection_id, decision, snapshot, snapshot_digest, reviewer, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      id,
      projectId,
      snapshot.collectionId,
      decision,
      JSON.stringify(snapshot),
      snapshotDigest(snapshot),
      reviewer,
      note ?? null,
      now
    )
  })
  return { id, decision, reviewer, at: now, snapshot, snapshotDigest: snapshotDigest(snapshot), ...(note ? { note } : {}) }
}

function recordsOf(projectId: string, collectionId: string): ReviewRecord[] {
  return metadataDatabase()
    .transaction((tx) =>
      tx.all<Row>(
        'SELECT * FROM review_records WHERE project_id = ? AND collection_id = ? ORDER BY created_at DESC, id LIMIT 200',
        projectId,
        collectionId
      )
    )
    .map(toRecord)
}

/** Every decision, newest first, each marked stale with the reasons when the current input or policy no longer matches it. */
export function listReviews(
  projectId: string,
  recordId: string
): { current: ReviewSnapshot; reviews: Array<ReviewRecord & { stale: string[] }> } {
  const current = currentSnapshot(projectId, recordId)
  return {
    current,
    reviews: recordsOf(projectId, current.collectionId).map((record) => ({ ...record, stale: staleReasons(record.snapshot, current) })),
  }
}

export function reviewGateFor(projectId: string, recordId: string): GateResult & { current: ReviewSnapshot } {
  const current = currentSnapshot(projectId, recordId)
  return { ...reviewGate(recordsOf(projectId, current.collectionId), current), current }
}
