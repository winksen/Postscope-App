import fs from 'node:fs/promises'
import path from 'node:path'
import { getAuditLogDir, isLibraryAuditLogEnabled } from './runtimeConfig'
import { log } from './logger'
import { currentLibraryProject } from './libraryStore'
import { HttpError } from './http'

/**
 * Append-only audit trail of who saved, opened and removed library collections: one JSON object per line in
 * `data/audit/library-YYYY-MM.jsonl`. Entries name the collection and the actor but never contain collection
 * content or credentials.
 *
 * Failure mode: fail closed. A change is preceded by an attempt line in `attempts-YYYY-MM.jsonl`, and every entry is
 * flushed to disk before the request is answered. When either cannot be written the request gets 503, so no governed
 * change is acknowledged, and no stored collection handed out, without a record.
 */
export type AuditAction =
  | 'save'
  | 'open'
  | 'delete'
  | 'member.set'
  | 'member.remove'
  | 'policy.set'
  | 'bulk.triage'
  | 'rotation.record'
  | 'service_token.create'
  | 'ingest.scan'
  | 'ingest.trust.set'
  | 'service_token.rotate'
  | 'service_token.revoke'
  | 'exception.request'
  | 'exception.decide'
  | 'baseline.propose'
  | 'baseline.decide'
  | 'policy.decide'
  | 'review.decide'
  | 'integration.set'
  | 'integration.test'
  | 'integration.rotate'
  | 'integration.replay'
  | 'integration.pause'
  | 'integration.remove'
  | 'issue.publish'
  | 'org.bootstrap'
  | 'project.create'
  | 'ownership.set'
  | 'ownership.apply'
  | 'webhooks.set'
  | 'preferences.set'
  | 'report.export'
  | 'evidence.export'
  | 'retention.prune'
  | 'retention.set'
  | 'project.export'
  | 'project.deletion.request'
  | 'project.deletion.cancel'
  | 'project.purge'
  | 'retention.apply'
  | 'denied'

export interface AuditEntry {
  action: AuditAction
  /** Collection id. */
  id: string
  /** Sanitized collection name, when known. */
  name?: string
  /** Signed-in user reported by the trusted proxy, if any. */
  user?: string | null
  ip: string
  requestId?: string
  /** Credentials scrubbed by the server before storing (saves only). */
  redactedCount?: number
  /** The save matched a collection that already existed (saves only). */
  deduplicated?: boolean
  /** Membership changes: the person or group affected and the role granted. */
  target?: string
  role?: string
  /** The acting person's actor id. */
  actor?: string
}

export class AuditUnavailableError extends HttpError {
  constructor() {
    super(503, 'The audit log cannot be written, so the request was not completed. Try again once the operator has fixed it.')
    this.name = 'AuditUnavailableError'
  }
}

let queue: Promise<unknown> = Promise.resolve()
/** Entries already written for a request, so a retry inside it keeps one event. */
const written = new Set<string>()
const WRITTEN_LIMIT = 1000

async function appendDurably(file: string, line: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  const handle = await fs.open(file, 'a', 0o600)
  try {
    await handle.appendFile(`${line}\n`, 'utf8')
    await handle.sync()
  } finally {
    await handle.close()
  }
}

/** Writes are serialized; a failed one rejects for its caller and does not stop the next. */
function enqueue(file: string, line: string): Promise<void> {
  const write = queue.then(() => appendDurably(file, line))
  queue = write.catch(() => undefined)
  return write.catch((error: unknown) => {
    log.error('Could not write the library audit log', { error: error instanceof Error ? error.message : String(error) })
    throw new AuditUnavailableError()
  })
}

/** Written before a change is made. It names who asked for what, never the request body. */
export function recordAuditAttempt(
  attempt: { method: string; path: string; user?: string | null; ip: string; requestId?: string },
  now = new Date()
): Promise<void> {
  if (!isLibraryAuditLogEnabled()) return Promise.resolve()
  const file = path.join(getAuditLogDir(), `attempts-${now.toISOString().slice(0, 7)}.jsonl`)
  return enqueue(file, JSON.stringify({ ts: now.toISOString(), ...attempt, user: attempt.user ?? null }))
}

export function auditLogPath(date = new Date()): string {
  return path.join(getAuditLogDir(), `library-${date.toISOString().slice(0, 7)}.jsonl`)
}

export function recordAudit(entry: AuditEntry, now = new Date()): Promise<void> {
  if (!isLibraryAuditLogEnabled()) return Promise.resolve()
  const line = JSON.stringify({
    ts: now.toISOString(),
    action: entry.action,
    id: entry.id,
    name: entry.name,
    user: entry.user ?? null,
    ...(currentLibraryProject() ? { project: currentLibraryProject() } : {}),
    ip: entry.ip,
    requestId: entry.requestId,
    ...(entry.redactedCount ? { redactedCount: entry.redactedCount } : {}),
    ...(entry.deduplicated ? { deduplicated: true } : {}),
    ...(entry.target ? { target: entry.target } : {}),
    ...(entry.role ? { role: entry.role } : {}),
    ...(entry.actor ? { actor: entry.actor } : {}),
  })
  const key = entry.requestId ? [entry.requestId, entry.action, entry.id, entry.target].join('|') : null
  if (key && written.has(key)) return Promise.resolve()
  return enqueue(auditLogPath(now), line).then(() => {
    if (!key) return
    written.add(key)
    if (written.size > WRITTEN_LIMIT) written.delete(written.values().next().value as string)
  })
}

/** Resolves once every queued audit entry has been written (graceful shutdown, tests). */
export function flushAuditLog(): Promise<void> {
  return queue.then(() => undefined)
}
