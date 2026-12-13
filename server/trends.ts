import { collectionTrends, type TrendScan } from '../src/lib/trends'
import type { IngestFinding } from '../src/lib/scanIngest'
import { listExceptions } from './exceptionStore'
import { openField } from './fieldCrypto'
import { metadataDatabase } from './projectStore'
import type { CiScanSummary } from './ciScans'

/** Every stored scan of the project (the store keeps a bounded number), with accepted risk as of today. */
export function projectTrends(projectId: string, now: number = Date.now()) {
  const rows = metadataDatabase().transaction((tx) =>
    tx.all<{ id: string; trust: string; summary: string; findings: string; received_at: number }>(
      'SELECT id, trust, summary, findings, received_at FROM ci_scans WHERE project_id = ?',
      projectId
    )
  )
  const scans = rows.map((row): TrendScan => {
    const summary = JSON.parse(row.summary) as Pick<CiScanSummary, 'collection' | 'policy' | 'engine' | 'analysis' | 'score'>
    return {
      id: row.id,
      receivedAt: row.received_at,
      trust: row.trust,
      collection: summary.collection.name,
      policy: summary.policy,
      rulesetDigest: summary.engine.rulesetDigest,
      complete: summary.analysis === 'complete',
      score: summary.score.total,
      findings: JSON.parse(openField(row.findings, 'ci_scans.findings', row.id)) as IngestFinding[],
    }
  })
  const today = new Date(now).toISOString().slice(0, 10)
  const accepted = listExceptions(projectId, 'approved').filter((exception) => exception.expires >= today)
  return {
    collections: collectionTrends(scans, now),
    acceptedRisk: {
      exceptions: accepted.length,
      occurrences: new Set(accepted.flatMap((exception) => exception.workflowIds)).size,
    },
    coverage: {
      scans: scans.length,
      partial: scans.filter((scan) => !scan.complete).length,
    },
  }
}
