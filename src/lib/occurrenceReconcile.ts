import type { FindingOwner } from './findingOwner'
import type { FindingStatus } from './findingLifecycle'
import { sha256Hex } from './sha256'

/**
 * Durable finding occurrences. The public fingerprint (`Finding` occurrences, SARIF `partialFingerprints`) is unchanged;
 * the workflow id is a separate, versioned key for the same place, scoped to a project and a logical collection. The
 * `fo1` prefix names the id scheme, so a later scheme can be introduced with the old id kept as an alias.
 */
export const WORKFLOW_ID_SCHEME = 'fo1'

export function workflowId(projectId: string, collectionId: string, fingerprint: string): string {
  return `${WORKFLOW_ID_SCHEME}_${sha256Hex(`${WORKFLOW_ID_SCHEME}|${projectId}|${collectionId}|${fingerprint}`).slice(0, 24)}`
}

export interface SeenOccurrence {
  fingerprint: string
  ruleId: string
  requestId?: string
  location?: string
  /** Collection name, folder names and request name, for ownership rules. Names only. */
  path?: string[]
}

export interface OccurrenceRecord extends SeenOccurrence {
  workflowId: string
  firstRevision: number
  lastRevision: number
  /** Whether the latest reconciled scan still found it. This is scanner presence, not a human status. */
  present: boolean
  /** Revision of the scan that last stopped finding it, when it is not present. */
  resolvedRevision?: number
  /** The earlier workflow id when the id scheme changed. */
  aliasOf?: string
  /** Human status (see findingLifecycle.ts). Not set by reconciliation itself. */
  status?: FindingStatus
  owner?: FindingOwner
  dueDate?: string
  ownerSource?: 'manual' | 'rule'
}

export interface ReconcileSummary {
  new: number
  recurring: number
  reappeared: number
  resolved: number
}

/**
 * Reconciles the previous records with what a scan of `revision` found. Records are matched by fingerprint, so a
 * reappearing occurrence keeps its workflow id. The result is the complete new set of records.
 */
export function reconcileOccurrences(
  previous: readonly OccurrenceRecord[],
  seen: readonly SeenOccurrence[],
  revision: number,
  ids: (fingerprint: string) => string
): { records: OccurrenceRecord[]; summary: ReconcileSummary } {
  const summary: ReconcileSummary = { new: 0, recurring: 0, reappeared: 0, resolved: 0 }
  const byFingerprint = new Map(previous.map((record) => [record.fingerprint, record]))
  const found = new Set<string>()
  const records: OccurrenceRecord[] = []
  for (const item of seen) {
    if (found.has(item.fingerprint)) continue
    found.add(item.fingerprint)
    const before = byFingerprint.get(item.fingerprint)
    if (!before) {
      summary.new += 1
      records.push({ ...item, workflowId: ids(item.fingerprint), firstRevision: revision, lastRevision: revision, present: true })
    } else {
      if (before.present) summary.recurring += 1
      else summary.reappeared += 1
      records.push({
        ...before,
        ...item,
        workflowId: before.workflowId,
        lastRevision: revision,
        present: true,
        resolvedRevision: undefined,
      })
    }
  }
  for (const before of previous) {
    if (found.has(before.fingerprint)) continue
    if (before.present) {
      summary.resolved += 1
      records.push({ ...before, present: false, resolvedRevision: revision })
    } else records.push(before)
  }
  return { records, summary }
}
