import type { BaselineEntry } from './baseline'

/**
 * What a baseline update does, in words a reviewer can approve: occurrences newly accepted, occurrences no longer in
 * the baseline, and occurrences that came back (were accepted before, were removed, are being accepted again). A
 * regeneration that accepts many occurrences at once is flagged as a blanket update, because it is a policy decision
 * and not a routine edit.
 */
export interface BaselineChange {
  added: BaselineEntry[]
  removed: BaselineEntry[]
  reappearing: BaselineEntry[]
  unchanged: number
  /** Added occurrences by rule id. */
  addedByRule: Record<string, number>
  blanket: boolean
}

/** More than this many newly accepted occurrences, or more than half of the existing baseline, makes an update blanket. */
export const BLANKET_ABSOLUTE = 20

export function compareBaselines(
  before: readonly BaselineEntry[],
  after: readonly BaselineEntry[],
  /** Fingerprints that were in an earlier baseline and later removed. */
  previouslyRemoved: ReadonlySet<string> = new Set()
): BaselineChange {
  const was = new Set(before.map((entry) => entry.fingerprint))
  const now = new Set(after.map((entry) => entry.fingerprint))
  const added = after.filter((entry) => !was.has(entry.fingerprint))
  const removed = before.filter((entry) => !now.has(entry.fingerprint))
  const reappearing = added.filter((entry) => previouslyRemoved.has(entry.fingerprint))
  const addedByRule: Record<string, number> = {}
  for (const entry of added) addedByRule[entry.ruleId] = (addedByRule[entry.ruleId] ?? 0) + 1
  const blanket = added.length > BLANKET_ABSOLUTE || (before.length > 0 && added.length > before.length / 2 && added.length >= 5)
  return { added, removed, reappearing, unchanged: after.length - added.length, addedByRule, blanket }
}

/** Plain lines for the CLI, a pull request or the review screen. */
export function baselineReviewLines(change: BaselineChange): string[] {
  const rules = Object.entries(change.addedByRule)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([rule, count]) => `${rule} x${count}`)
  const lines = [
    `Newly accepted: ${change.added.length}${rules.length ? ` (${rules.join(', ')})` : ''}`,
    `No longer accepted: ${change.removed.length}`,
    `Accepted again after removal: ${change.reappearing.length}`,
    `Unchanged: ${change.unchanged}`,
  ]
  if (change.blanket) lines.push('This accepts many findings at once. It is a policy decision and needs a reviewer.')
  return lines
}
