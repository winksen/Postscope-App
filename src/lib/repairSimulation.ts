import type { Finding } from './auditor'
import { narrowFix, type RepairFix, type RequestExclusions } from './repairEngine'

export interface RepairSimulation {
  /** What would remain after the selected fixes, with partly fixed findings narrowed to the occurrences nothing fixes. */
  remaining: Finding[]
  /** Findings every occurrence of which the selection fixes. */
  cleared: string[]
  /** Findings of which the selection fixes some requests and leaves others. */
  partial: Array<{ findingId: string; fixed: number; remaining: number }>
  /** Findings whose estimate assumes a fix with no listed requests clears everything it was raised for. */
  uncertain: string[]
}

/**
 * Applies the selected automatic fixes to the findings one occurrence at a time, honouring requests the reviewer left out. A finding disappears only when the
 * requests the selected fixes touch cover every request it names; otherwise it stays, narrowed to the requests left.
 */
export function simulateRepair(
  findings: readonly Finding[],
  fixes: readonly RepairFix[],
  selectedIds: ReadonlySet<string>,
  excluded?: RequestExclusions,
  /** Fixes an earlier apply skipped (the collection no longer matched), which therefore changed nothing. */
  skippedFixIds?: ReadonlySet<string>
): RepairSimulation {
  // A fix that lost every one of its requests changes nothing, so it is not selected at all.
  const selected = fixes
    .filter((fix) => selectedIds.has(fix.id) && fix.status === 'auto' && !skippedFixIds?.has(fix.id))
    .map((original) => ({ original, narrowed: narrowFix(original, excluded) }))
    .filter(({ original, narrowed }) => original.affectedRequests.length === 0 || narrowed.affectedRequests.length > 0)
    .map(({ narrowed }) => narrowed)
  const remaining: Finding[] = []
  const cleared: string[] = []
  const partial: RepairSimulation['partial'] = []
  const uncertain: string[] = []
  for (const finding of findings) {
    const mine = selected.filter((fix) => fix.sourceFindingId === finding.id)
    if (!mine.length) {
      remaining.push(finding)
      continue
    }
    const wholeFinding = mine.some((fix) => fix.affectedRequests.length === 0)
    const covered = new Set(mine.flatMap((fix) => fix.affectedRequests.map((target) => target.requestId)))
    const left = finding.affected.filter((id) => !covered.has(id))
    if (wholeFinding || finding.affected.length === 0 || left.length === 0) {
      cleared.push(finding.id)
      if (wholeFinding && finding.affected.length > 0) uncertain.push(finding.id)
      continue
    }
    partial.push({ findingId: finding.id, fixed: finding.affected.length - left.length, remaining: left.length })
    const stays = new Set(left)
    remaining.push({
      ...finding,
      affected: left,
      ...(finding.evidence
        ? { evidence: finding.evidence.filter((item) => item.requestId === undefined || stays.has(item.requestId)) }
        : {}),
    })
  }
  return { remaining, cleared, partial, uncertain }
}
