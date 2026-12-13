import { openField, sealField } from './fieldCrypto'
import { createHash, randomUUID } from 'node:crypto'
import type { IngestFinding, ScanIngest } from '../src/lib/scanIngest'
import type { CiTrust } from '../src/lib/ciTrust'
import { ProjectError, metadataDatabase } from './projectStore'

const MAX_SCANS_PER_PROJECT = 500

export interface CiScanSummary {
  id: string
  trust: CiTrust
  trustReason: string
  receivedAt: number
  tokenId: string
  run: ScanIngest['run']
  collection: ScanIngest['collection']
  engine: ScanIngest['engine']
  policy: ScanIngest['policy']
  score: ScanIngest['score']
  analysis: ScanIngest['analysis']
  findings: { total: number; critical: number; warning: number; info: number }
}

interface Row {
  id: string
  token_id: string
  body_digest: string
  trust: string
  trust_reason: string
  summary: string
  findings: string
  received_at: number
}

const counts = (findings: readonly IngestFinding[]) => ({
  total: findings.length,
  critical: findings.filter((item) => item.severity === 'critical').length,
  warning: findings.filter((item) => item.severity === 'warning').length,
  info: findings.filter((item) => item.severity === 'info').length,
})

const toSummary = (row: Row): CiScanSummary => {
  const stored = JSON.parse(row.summary) as Omit<CiScanSummary, 'id' | 'trust' | 'trustReason' | 'receivedAt' | 'tokenId' | 'findings'>
  return {
    id: row.id,
    trust: row.trust as CiTrust,
    trustReason: row.trust_reason,
    receivedAt: row.received_at,
    tokenId: row.token_id,
    ...stored,
    findings: counts(JSON.parse(openField(row.findings, 'ci_scans.findings', row.id)) as IngestFinding[]),
  }
}

/** The digest of what was sent, so a retry can be told from a different document sent with the same key. */
export function bodyDigest(scan: ScanIngest): string {
  return createHash('sha256').update(JSON.stringify(scan)).digest('hex')
}

/**
 * Stores one validated scan. The same idempotency key with the same document returns the scan that was stored first
 * (`duplicate`), so a retried CI run creates one scan. The same key with a different document is a conflict. The trust
 * label is decided by the caller from how the request was authenticated and signed; the document cannot choose it.
 */
export function storeCiScan(
  projectId: string,
  tokenId: string,
  idempotencyKey: string,
  scan: ScanIngest,
  verdict: { trust: CiTrust; reason: string },
  now: number = Date.now()
): { scan: CiScanSummary; duplicate: boolean } {
  const digest = bodyDigest(scan)
  return metadataDatabase().transaction((tx) => {
    const existing = tx.get<Row>('SELECT * FROM ci_scans WHERE project_id = ? AND idempotency_key = ?', projectId, idempotencyKey)
    if (existing) {
      if (existing.body_digest !== digest) throw new ProjectError(409, 'This idempotency key was already used for a different document.')
      return { scan: toSummary(existing), duplicate: true }
    }
    const id = randomUUID()
    const { findings, project: _project, schema: _schema, version: _version, ...summary } = scan
    tx.run(
      'INSERT INTO ci_scans (id, project_id, token_id, idempotency_key, body_digest, trust, trust_reason, summary, findings, received_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      id,
      projectId,
      tokenId,
      idempotencyKey,
      digest,
      verdict.trust,
      verdict.reason,
      JSON.stringify(summary),
      sealField(JSON.stringify(findings), 'ci_scans.findings', id),
      now
    )
    tx.run(
      'DELETE FROM ci_scans WHERE project_id = ? AND id NOT IN (SELECT id FROM ci_scans WHERE project_id = ? ORDER BY received_at DESC, id LIMIT ?)',
      projectId,
      projectId,
      MAX_SCANS_PER_PROJECT
    )
    return { scan: toSummary(tx.get<Row>('SELECT * FROM ci_scans WHERE id = ?', id) as Row), duplicate: false }
  })
}

export function listCiScans(projectId: string, limit = 50): CiScanSummary[] {
  return metadataDatabase()
    .transaction((tx) =>
      tx.all<Row>(
        'SELECT * FROM ci_scans WHERE project_id = ? ORDER BY received_at DESC, id LIMIT ?',
        projectId,
        Math.min(Math.max(limit, 1), 200)
      )
    )
    .map(toSummary)
}
