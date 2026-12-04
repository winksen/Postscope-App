import { RULES, isRuleId } from '../src/lib/rules'
import { listProposals } from './baselineStore'
import { listExceptions } from './exceptionStore'
import { listOccurrences } from './occurrenceStore'
import { listRotations } from './rotationStore'
import { listDrafts } from './policyDrafts'
import { projectPolicyHistory } from './projectPolicy'
import { metadataDatabase } from './projectStore'

export const EVIDENCE_SCHEMA = 'postscope-decision-evidence'

/** A critical occurrence the latest scan still finds and no approved exception covers. */
export interface UnacceptedCritical {
  collectionId: string
  workflowId: string
  ruleId: string
  status: string
}

/**
 * Machine readable record of every decision that shapes what a project reports: exception requests and their approvals,
 * baseline and policy proposals, review decisions, and the critical occurrences that nothing has accepted. Read only; it
 * never contains finding evidence, only identifiers, rule ids, people, times and reasons.
 */
export function decisionEvidence(projectId: string, now: number = Date.now()) {
  const db = metadataDatabase()
  const collections = db.transaction((tx) =>
    tx.all<{ collection_id: string }>(
      'SELECT DISTINCT collection_id FROM finding_occurrences WHERE project_id = ? ORDER BY collection_id',
      projectId
    )
  )
  const unacceptedCritical: UnacceptedCritical[] = []
  for (const { collection_id: collectionId } of collections) {
    for (const record of listOccurrences(projectId, collectionId)) {
      // The default severity of the rule. A project policy can only change it through a reviewed, published policy.
      if (!record.present || !isRuleId(record.ruleId) || RULES[record.ruleId].severity !== 'critical') continue
      if (record.status === 'accepted_risk') continue
      unacceptedCritical.push({ collectionId, workflowId: record.workflowId, ruleId: record.ruleId, status: record.status ?? 'open' })
    }
  }
  const reviews = db.transaction((tx) =>
    tx.all<{ id: string; collection_id: string; decision: string; snapshot_digest: string; reviewer: string; created_at: number }>(
      'SELECT id, collection_id, decision, snapshot_digest, reviewer, created_at FROM review_records WHERE project_id = ? ORDER BY created_at DESC, id LIMIT 500',
      projectId
    )
  )
  return {
    schema: EVIDENCE_SCHEMA,
    version: 1,
    projectId,
    generatedAt: new Date(now).toISOString(),
    exceptions: listExceptions(projectId).map(
      ({ id, state, expires, requestedBy, requestedAt, decidedBy, decidedAt, decisionNote, workflowIds, justification }) => ({
        id,
        state,
        expires,
        requestedBy,
        requestedAt,
        decidedBy,
        decidedAt,
        decisionNote,
        justification,
        workflowIds,
      })
    ),
    baselineProposals: listProposals(projectId).map(({ id, state, counts, blanket, proposedBy, proposedAt, decidedBy, decidedAt }) => ({
      id,
      state,
      counts,
      blanket,
      proposedBy,
      proposedAt,
      decidedBy,
      decidedAt,
    })),
    policyVersions: projectPolicyHistory(projectId).map(({ version, digest, updatedBy, updatedAt, reviewedBy, draftId }) => ({
      version,
      digest,
      updatedBy,
      updatedAt,
      reviewedBy,
      draftId,
    })),
    policyDrafts: listDrafts(projectId).map(({ id, state, baseVersion, digest, author, createdAt, decidedBy, decidedAt }) => ({
      id,
      state,
      baseVersion,
      digest,
      author,
      createdAt,
      decidedBy,
      decidedAt,
    })),
    reviews: reviews.map((row) => ({
      id: row.id,
      collectionId: row.collection_id,
      decision: row.decision,
      snapshotDigest: row.snapshot_digest,
      reviewer: row.reviewer,
      at: row.created_at,
    })),
    rotations: listRotations(projectId).map(({ id, workflowId, state, reference, recordedBy, at }) => ({
      id,
      workflowId,
      state,
      reference,
      recordedBy,
      at,
    })),
    unacceptedCritical,
  }
}
