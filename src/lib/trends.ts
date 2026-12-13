/**
 * Trends over stored CI scans. Two scans are compared only when they were made the same way (trust, policy, mode and
 * rules) and both are complete; otherwise the point says why it has no difference, so a weaker policy is never drawn as
 * an improvement. A period without scans has no point: it is never filled with zeros.
 */
export interface TrendScan {
  id: string
  receivedAt: number
  trust: string
  collection: string
  policy: { digest: string; mode: string }
  rulesetDigest: string
  complete: boolean
  score: number
  findings: readonly { fingerprint: string; severity: 'critical' | 'warning' | 'info' }[]
}

export type Incomparable = 'first_scan' | 'policy_changed' | 'rules_changed' | 'trust_changed' | 'partial_analysis'

export interface TrendPoint {
  scanId: string
  receivedAt: number
  /** Scans with the same number were made the same way; scores are only comparable inside one cohort. */
  cohort: number
  score: number
  complete: boolean
  open: number
  critical: number
  newOccurrences: number | null
  resolvedOccurrences: number | null
  notCompared?: Incomparable
}

export interface CollectionTrend {
  collection: string
  points: TrendPoint[]
  latestAgeDays: number
  /** Days since each open occurrence was first seen within the stored scans of the latest cohort. */
  openAgeDays: { oldest: number; median: number } | null
}

const DAY = 86_400_000

function difference(previous: TrendScan, current: TrendScan): Incomparable | null {
  if (previous.policy.digest !== current.policy.digest || previous.policy.mode !== current.policy.mode) return 'policy_changed'
  if (previous.rulesetDigest !== current.rulesetDigest) return 'rules_changed'
  if (previous.trust !== current.trust) return 'trust_changed'
  return null
}

export function collectionTrends(scans: readonly TrendScan[], now: number): CollectionTrend[] {
  const byCollection = new Map<string, TrendScan[]>()
  for (const scan of scans) byCollection.set(scan.collection, [...(byCollection.get(scan.collection) ?? []), scan])
  return [...byCollection]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([collection, list]) => {
      list.sort((left, right) => left.receivedAt - right.receivedAt || left.id.localeCompare(right.id))
      let cohort = 0
      let previous: TrendScan | null = null
      /** The last complete scan of this cohort: a partial one misses findings, so nothing is measured against it. */
      let reference: TrendScan | null = null
      const firstSeen = new Map<string, number>()
      const points = list.map((scan): TrendPoint => {
        const changed: Incomparable | null = previous ? difference(previous, scan) : 'first_scan'
        if (changed) {
          cohort += 1
          reference = null
          firstSeen.clear()
        }
        const current = new Set(scan.findings.map((finding) => finding.fingerprint))
        for (const fingerprint of current) if (!firstSeen.has(fingerprint)) firstSeen.set(fingerprint, scan.receivedAt)
        const notCompared: Incomparable | null = !scan.complete ? 'partial_analysis' : reference ? null : (changed ?? 'partial_analysis')
        const before = new Set(reference?.findings.map((finding) => finding.fingerprint))
        const point: TrendPoint = {
          scanId: scan.id,
          receivedAt: scan.receivedAt,
          cohort,
          score: scan.score,
          complete: scan.complete,
          open: current.size,
          critical: new Set(scan.findings.filter((finding) => finding.severity === 'critical').map((finding) => finding.fingerprint)).size,
          newOccurrences: notCompared ? null : [...current].filter((fingerprint) => !before.has(fingerprint)).length,
          resolvedOccurrences: notCompared ? null : [...before].filter((fingerprint) => !current.has(fingerprint)).length,
          ...(notCompared ? { notCompared } : {}),
        }
        previous = scan
        if (scan.complete) reference = scan
        return point
      })
      const latest = list[list.length - 1]
      const ages = [...new Set(latest.findings.map((finding) => finding.fingerprint))]
        .map((fingerprint) => Math.floor((now - (firstSeen.get(fingerprint) ?? now)) / DAY))
        .sort((left, right) => left - right)
      return {
        collection,
        points,
        latestAgeDays: Math.floor((now - latest.receivedAt) / DAY),
        openAgeDays: ages.length ? { oldest: ages[ages.length - 1], median: ages[Math.floor((ages.length - 1) / 2)] } : null,
      }
    })
}
