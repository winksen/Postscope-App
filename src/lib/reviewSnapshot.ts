import { canonicalJson } from './canonicalJson'
import { sha256Hex } from './sha256'

/** Everything a review decision applies to. A decision is valid only while all of it is unchanged. */
export interface ReviewSnapshot {
  collectionId: string
  /** Revision of the logical collection that was reviewed, and the hash of its content. */
  revision: number
  contentHash: string
  /** Environment names and kinds attached to that revision. */
  environmentsDigest: string
  /** Active project policy: version and digest, or `none`. */
  policyVersion: number
  policyDigest: string
  /** Rules and severities the engine applied. */
  rulesetDigest: string
  /** Digest of the occurrences that were present, so a scan with different results is a different input. */
  findingsDigest: string
}

export type ReviewDecision = 'approve' | 'reject'

/** The identity of a snapshot, stored with the decision. */
export function snapshotDigest(snapshot: ReviewSnapshot): string {
  return sha256Hex(canonicalJson(snapshot)).slice(0, 32)
}

export function digestOfFingerprints(fingerprints: readonly string[]): string {
  return sha256Hex(canonicalJson([...fingerprints].sort())).slice(0, 32)
}

const FIELDS: Array<[keyof ReviewSnapshot, string]> = [
  ['revision', 'the collection has a newer revision'],
  ['contentHash', 'the collection content changed'],
  ['environmentsDigest', 'the environments changed'],
  ['policyDigest', 'the project policy changed'],
  ['policyVersion', 'the project policy was republished'],
  ['rulesetDigest', 'the rules changed'],
  ['findingsDigest', 'the scan results changed'],
]

/** Why a recorded snapshot no longer matches the current one; empty when it still applies. */
export function staleReasons(recorded: ReviewSnapshot, current: ReviewSnapshot): string[] {
  if (recorded.collectionId !== current.collectionId) return ['the review belongs to another collection']
  return FIELDS.filter(([key]) => recorded[key] !== current[key]).map(([, reason]) => reason)
}

export interface ReviewRecordView {
  id: string
  decision: ReviewDecision
  reviewer: string
  at: number
  snapshot: ReviewSnapshot
}

export interface GateResult {
  pass: boolean
  reason: string
  /** The decision the gate relied on, when there was one. */
  reviewId?: string
  stale?: string[]
}

/**
 * A release gate passes only on an approval of exactly the current input and policy. The newest decision counts: a later
 * rejection withdraws an earlier approval, and an approval that no longer matches is stale and is never reused.
 */
export function reviewGate(records: readonly ReviewRecordView[], current: ReviewSnapshot): GateResult {
  const latest = [...records].sort((a, b) => b.at - a.at)[0]
  if (!latest) return { pass: false, reason: 'no review decision exists for this collection' }
  if (latest.decision === 'reject')
    return { pass: false, reason: 'the latest review decision refused this collection', reviewId: latest.id }
  const stale = staleReasons(latest.snapshot, current)
  if (stale.length) return { pass: false, reason: `the approval is stale: ${stale.join('; ')}`, reviewId: latest.id, stale }
  return { pass: true, reason: 'approved for exactly this input and policy', reviewId: latest.id }
}
