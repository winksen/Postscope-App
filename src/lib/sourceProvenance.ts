/**
 * Where a collection came from and whether it can still be trusted as that source. A fetched collection has a record (source,
 * id, digest, revision, time). Review needs three separate answers: is the file still exactly what was downloaded, how old
 * is it, and did a re-fetch bring anything new. They are kept apart so a locally edited copy is never described as the source.
 */
export interface SourceRecord {
  source: 'postman-api'
  sourceId: string
  /** Digest of the bytes the service returned. */
  digest: string
  /** Digest of the file as written to disk. A different digest later means the file was edited. */
  fileDigest?: string
  revision?: string
  fetchedAt: string
  /** The last time the source was checked, which is later than `fetchedAt` when a re-fetch found nothing new. */
  lastCheckedAt?: string
  bytes: number
}

export const DEFAULT_MAX_AGE_HOURS = 24

export type SourceState = 'current' | 'stale' | 'locally-modified' | 'unverified'

export interface SourceAssessment {
  state: SourceState
  /** Age of the last check in whole hours. */
  ageHours: number
  /** Plain sentences for a review. */
  lines: string[]
  /** True when the file may be described as the downloaded source. */
  isDownloadedInput: boolean
}

export function parseSourceRecord(value: unknown): SourceRecord | null {
  if (typeof value !== 'object' || value === null) return null
  const record = value as Record<string, unknown>
  const text = (key: string) => (typeof record[key] === 'string' ? (record[key] as string) : undefined)
  const sourceId = text('sourceId')
  const digest = text('digest')
  const fetchedAt = text('fetchedAt')
  if (record.source !== 'postman-api' || !sourceId || !digest || !fetchedAt || Number.isNaN(Date.parse(fetchedAt))) return null
  if (!/^sha256:[0-9a-f]{64}$/.test(digest)) return null
  return {
    source: 'postman-api',
    sourceId,
    digest,
    ...(text('fileDigest') ? { fileDigest: text('fileDigest') } : {}),
    ...(text('revision') ? { revision: text('revision') } : {}),
    fetchedAt,
    ...(text('lastCheckedAt') && !Number.isNaN(Date.parse(text('lastCheckedAt') as string))
      ? { lastCheckedAt: text('lastCheckedAt') }
      : {}),
    bytes: typeof record.bytes === 'number' ? record.bytes : 0,
  }
}

/**
 * Assesses a file against its record. `fileDigest` is the digest of the file now on disk. A file without a stored file digest
 * cannot be shown to be unmodified, so it is `unverified` rather than `current`.
 */
export function assessSource(record: SourceRecord, fileDigest: string, now: Date, maxAgeHours = DEFAULT_MAX_AGE_HOURS): SourceAssessment {
  const checked = Date.parse(record.lastCheckedAt ?? record.fetchedAt)
  const ageHours = Math.max(0, Math.floor((now.getTime() - checked) / 3_600_000))
  const lines = [
    `Source: Postman API collection ${record.sourceId}`,
    `Fetched ${record.fetchedAt}${record.lastCheckedAt && record.lastCheckedAt !== record.fetchedAt ? `, last checked ${record.lastCheckedAt}` : ''}`,
  ]
  if (record.revision) lines.push(`Revision: ${record.revision}`)
  lines.push(`Content: ${record.digest}`)
  let state: SourceState
  if (record.fileDigest === undefined) {
    state = 'unverified'
    lines.push('The record has no digest of the saved file, so it cannot be shown that the file is unchanged since it was downloaded.')
  } else if (record.fileDigest !== fileDigest) {
    state = 'locally-modified'
    lines.push('This file differs from what was downloaded. It is a locally modified copy and is not the source.')
  } else if (ageHours > maxAgeHours) {
    state = 'stale'
    lines.push(
      `The source was last checked ${ageHours} hours ago, more than the ${maxAgeHours} hour limit. Fetch it again before relying on this scan.`
    )
  } else {
    state = 'current'
    lines.push(`The file is the downloaded source, checked ${ageHours} hour(s) ago.`)
  }
  return { state, ageHours, lines, isDownloadedInput: state === 'current' || state === 'stale' }
}

export interface ReconcileResult {
  /** `same` when the source returned the same content as before, so no new revision exists. */
  revision: 'same' | 'new' | 'first'
  record: SourceRecord
}

/**
 * Combines a previous record with a fresh fetch. When the content digest is unchanged the earlier record is kept (same fetch
 * time, same revision) and only `lastCheckedAt` moves, so a retry or a scheduled re-check does not look like a new revision.
 */
export function reconcileFetch(previous: SourceRecord | null, fresh: SourceRecord): ReconcileResult {
  if (!previous || previous.sourceId !== fresh.sourceId) return { revision: 'first', record: fresh }
  if (previous.digest === fresh.digest) return { revision: 'same', record: { ...previous, lastCheckedAt: fresh.fetchedAt } }
  return { revision: 'new', record: fresh }
}
