/**
 * The human status of a tracked finding occurrence. It is kept apart from scanner presence: marking an occurrence done
 * never removes it from security counts, and only a later scan that no longer finds it can verify the resolution.
 */
export const FINDING_STATUSES = ['open', 'in_progress', 'accepted_risk', 'verified_resolved'] as const
export type FindingStatus = (typeof FINDING_STATUSES)[number]

export const STATUS_LABELS: Record<FindingStatus, string> = {
  open: 'Open',
  in_progress: 'In progress',
  accepted_risk: 'Accepted risk',
  verified_resolved: 'Verified resolved',
}

/** Transitions a person may make. `verified_resolved` is never chosen by a person; a qualifying scan sets it. */
const HUMAN: Record<FindingStatus, readonly FindingStatus[]> = {
  open: ['in_progress', 'accepted_risk'],
  in_progress: ['open', 'accepted_risk'],
  accepted_risk: ['open', 'in_progress'],
  verified_resolved: ['open'],
}

export function isFindingStatus(value: unknown): value is FindingStatus {
  return typeof value === 'string' && (FINDING_STATUSES as readonly string[]).includes(value)
}

export function canTransition(from: FindingStatus, to: FindingStatus): boolean {
  return HUMAN[from].includes(to)
}

export function allowedTransitions(from: FindingStatus): readonly FindingStatus[] {
  return HUMAN[from]
}

/**
 * What a scan does to the status. An occurrence that was present and is now gone is verified resolved (whatever its
 * status was, so an accepted risk that was fixed is recorded as fixed). One that was verified resolved and is found
 * again is reopened under the same id. Everything else is left alone.
 */
export function statusAfterScan(status: FindingStatus, wasPresent: boolean, isPresent: boolean): FindingStatus {
  if (wasPresent && !isPresent) return 'verified_resolved'
  if (!wasPresent && isPresent && status === 'verified_resolved') return 'open'
  return status
}

/** Occurrences that still count for security: anything the latest scan found, whatever its human status. */
export function countsForSecurity(present: boolean): boolean {
  return present
}
