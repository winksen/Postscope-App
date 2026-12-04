import { createHmac, timingSafeEqual } from 'node:crypto'
import { validateBinding, type TrustBinding } from '../src/lib/ciTrust'
import { getIngestSigningKeys } from './runtimeConfig'
import { ProjectError, metadataDatabase } from './projectStore'

interface Row {
  repository: string
  refs: string
  workflow: string | null
  updated_by: string
  updated_at: number
}

export function getBinding(projectId: string): (TrustBinding & { updatedBy: string; updatedAt: number }) | null {
  const row = metadataDatabase().transaction((tx) => tx.get<Row>('SELECT * FROM ingest_trust WHERE project_id = ?', projectId))
  return row
    ? {
        repository: row.repository,
        refs: JSON.parse(row.refs) as string[],
        ...(row.workflow ? { workflow: row.workflow } : {}),
        updatedBy: row.updated_by,
        updatedAt: row.updated_at,
      }
    : null
}

export function setBinding(projectId: string, input: unknown, by: string, now: number = Date.now()): TrustBinding {
  const binding = validateBinding(input)
  if ('problem' in binding) throw new ProjectError(400, binding.problem)
  metadataDatabase().transaction((tx) =>
    tx.run(
      `INSERT INTO ingest_trust (project_id, repository, refs, workflow, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(project_id) DO UPDATE SET repository = excluded.repository, refs = excluded.refs, workflow = excluded.workflow, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
      projectId,
      binding.repository,
      JSON.stringify(binding.refs),
      binding.workflow ?? null,
      by,
      now
    )
  )
  return binding
}

/** Key ids the operator configured for this project. Never the secrets. */
export function signingKeyIds(projectId: string): string[] {
  return getIngestSigningKeys()
    .filter((key) => key.projectId === projectId)
    .map((key) => key.keyId)
}

export type SignatureCheck = 'absent' | 'valid' | 'invalid'

/**
 * Checks `X-PostScope-Signature: v1=<key id>:<hex>`, an HMAC-SHA256 of the exact request body under a key the operator
 * configured for this project. A header that is present and wrong is `invalid`, which the caller refuses, so a forged
 * signature is never quietly downgraded to an unsigned result.
 */
export function checkSignature(projectId: string, header: string | string[] | undefined, body: string): SignatureCheck {
  if (header === undefined) return 'absent'
  const match = typeof header === 'string' ? /^v1=([A-Za-z0-9_-]{1,32}):([0-9a-f]{64})$/.exec(header) : null
  const key = match ? getIngestSigningKeys().find((item) => item.projectId === projectId && item.keyId === match[1]) : undefined
  // Compute a digest either way so the time taken does not say whether the key id exists.
  const actual = createHmac('sha256', key?.secret ?? 'unknown-key-placeholder-unknown-key-placeholder')
    .update(body, 'utf8')
    .digest()
  const claimed = Buffer.from(match?.[2] ?? '0'.repeat(64), 'hex')
  return key && match && claimed.length === actual.length && timingSafeEqual(claimed, actual) ? 'valid' : 'invalid'
}

/** What a sender runs to produce the header. Used by tests and documentation. */
export function signBody(secret: string, keyId: string, body: string): string {
  return `v1=${keyId}:${createHmac('sha256', secret).update(body, 'utf8').digest('hex')}`
}
