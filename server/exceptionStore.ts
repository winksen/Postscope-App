import { openField, sealField } from './fieldCrypto'
import { randomUUID } from 'node:crypto'
import { EXCEPTION_STATES, validateExceptionRequest, type ExceptionRequestInput, type ExceptionState } from '../src/lib/exceptionRequest'
import type { FindingStatus } from '../src/lib/findingLifecycle'
import { writeStatus } from './occurrenceStore'
import { ProjectError, metadataDatabase } from './projectStore'

export interface FindingException {
  id: string
  state: ExceptionState
  justification: string
  expires: string
  attachments: string[]
  requestedBy: string
  requestedAt: number
  decidedBy?: string
  decidedAt?: number
  decisionNote?: string
  workflowIds: string[]
}

interface Row {
  id: string
  state: string
  justification: string
  expires: string
  attachments: string
  requested_by: string
  requested_at: number
  decided_by: string | null
  decided_at: number | null
  decision_note: string | null
}

/** The clock the workflow uses. It is explicit so tests, the CLI and the server agree, and a client's time zone is never read. */
export const utcDay = (now: number): string => new Date(now).toISOString().slice(0, 10)

export class ExceptionInvalidError extends ProjectError {
  constructor(readonly problems: string[]) {
    super(400, problems.join(' '))
  }
}

type Tx = Parameters<Parameters<ReturnType<typeof metadataDatabase>['transaction']>[0]>[0]

function toException(tx: Tx, row: Row): FindingException {
  return {
    id: row.id,
    state: row.state as ExceptionState,
    justification: openField(row.justification, 'finding_exceptions.justification', row.id),
    expires: row.expires,
    attachments: JSON.parse(row.attachments) as string[],
    requestedBy: row.requested_by,
    requestedAt: row.requested_at,
    ...(row.decided_by ? { decidedBy: row.decided_by } : {}),
    ...(row.decided_at !== null ? { decidedAt: row.decided_at } : {}),
    ...(row.decision_note ? { decisionNote: openField(row.decision_note, 'finding_exceptions.decision_note', row.id) } : {}),
    workflowIds: tx
      .all<{ workflow_id: string }>('SELECT workflow_id FROM finding_exception_scope WHERE exception_id = ? ORDER BY workflow_id', row.id)
      .map((r) => r.workflow_id),
  }
}

/**
 * Records a request. Nothing about the findings changes: their status and the scanner result stay as they are, so every
 * gate still sees them. The named findings must exist in this project, be present in their latest scan and not already be
 * covered by another open request.
 */
export function requestException(projectId: string, input: ExceptionRequestInput, by: string, now: number = Date.now()): FindingException {
  const { request, problems } = validateExceptionRequest(input, utcDay(now))
  if (!request) throw new ExceptionInvalidError(problems)
  return metadataDatabase().transaction((tx) => {
    const bad: string[] = []
    for (const id of request.workflowIds) {
      const row = tx.get<{ present: number; status: string }>(
        'SELECT present, status FROM finding_occurrences WHERE workflow_id = ? AND project_id = ?',
        id,
        projectId
      )
      if (!row) bad.push(`${id} is not a finding of this project`)
      else if (row.present !== 1 || row.status === 'verified_resolved') bad.push(`${id} is already resolved`)
      else if (
        tx.get(
          `SELECT 1 AS present FROM finding_exception_scope s JOIN finding_exceptions e ON e.id = s.exception_id
           WHERE s.workflow_id = ? AND e.project_id = ? AND e.state IN ('requested', 'approved')`,
          id,
          projectId
        )
      )
        bad.push(`${id} already has an open exception`)
    }
    if (bad.length) throw new ExceptionInvalidError(bad)
    const id = randomUUID()
    tx.run(
      'INSERT INTO finding_exceptions (id, project_id, state, justification, expires, attachments, requested_by, requested_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      id,
      projectId,
      'requested',
      sealField(request.justification, 'finding_exceptions.justification', id),
      request.expires,
      JSON.stringify(request.attachments),
      by,
      now
    )
    for (const workflow of request.workflowIds)
      tx.run('INSERT INTO finding_exception_scope (exception_id, workflow_id) VALUES (?, ?)', id, workflow)
    return toException(tx, tx.get<Row>('SELECT * FROM finding_exceptions WHERE id = ?', id) as Row)
  })
}

export function listExceptions(projectId: string, state?: string): FindingException[] {
  if (state !== undefined && !(EXCEPTION_STATES as readonly string[]).includes(state))
    throw new ProjectError(400, `state must be one of ${EXCEPTION_STATES.join(', ')}.`)
  return metadataDatabase().transaction((tx) =>
    tx
      .all<Row>(
        `SELECT * FROM finding_exceptions WHERE project_id = ? ${state ? 'AND state = ?' : ''} ORDER BY requested_at DESC, id LIMIT 200`,
        ...(state ? [projectId, state] : [projectId])
      )
      .map((row) => toException(tx, row))
  )
}

export function getException(projectId: string, id: string): FindingException | null {
  return metadataDatabase().transaction((tx) => {
    const row = tx.get<Row>('SELECT * FROM finding_exceptions WHERE id = ? AND project_id = ?', id, projectId)
    return row ? toException(tx, row) : null
  })
}

/** The requester takes a request back before anyone decides on it. */
export function withdrawException(projectId: string, id: string, by: string, now: number = Date.now()): FindingException {
  return metadataDatabase().transaction((tx) => {
    const row = tx.get<Row>('SELECT * FROM finding_exceptions WHERE id = ? AND project_id = ?', id, projectId)
    if (!row) throw new ProjectError(404, 'Exception not found')
    if (row.requested_by !== by) throw new ProjectError(403, 'Only the requester can withdraw a request.')
    if (row.state !== 'requested') throw new ProjectError(400, `A ${row.state} exception cannot be withdrawn.`)
    tx.run("UPDATE finding_exceptions SET state = 'withdrawn', decided_by = ?, decided_at = ? WHERE id = ?", by, now, id)
    return toException(tx, tx.get<Row>('SELECT * FROM finding_exceptions WHERE id = ?', id) as Row)
  })
}

/** Whether the person who asked may also decide. Separation is on unless the deployment turns it off explicitly. */
export function separationRequired(env: NodeJS.ProcessEnv = process.env): boolean {
  return !/^(0|false|no|off)$/i.test(env.EXCEPTION_REQUIRE_SEPARATION ?? '')
}

export type ExceptionDecision = 'approve' | 'reject' | 'revoke'

/**
 * Decides on a request. The caller has already been authorized for `exception.decide` (reviewer or administrator) on this
 * project; this checks the rest: separation of requester and approver, a reason for a refusal, and that the request is
 * in the right state. Approving sets the named findings to accepted risk (a human decision) and leaves the scanner result
 * (`present`) alone, so counts and the original findings are preserved. Revoking returns them to open.
 */
export function decideException(
  projectId: string,
  id: string,
  decision: unknown,
  by: string,
  noteInput: unknown,
  options: { now?: number; separation?: boolean } = {}
): FindingException {
  if (decision !== 'approve' && decision !== 'reject' && decision !== 'revoke')
    throw new ProjectError(400, 'decision must be approve, reject or revoke.')
  let note: string | undefined
  if (noteInput !== undefined && noteInput !== null && noteInput !== '') {
    if (typeof noteInput !== 'string' || noteInput.length > 500) throw new ProjectError(400, 'note must be text of at most 500 characters.')
    note = noteInput
  }
  if (decision !== 'approve' && !note) throw new ProjectError(400, `A ${decision === 'reject' ? 'refusal' : 'revocation'} needs a reason.`)
  const now = options.now ?? Date.now()
  const separation = options.separation ?? separationRequired()
  return metadataDatabase().transaction((tx) => {
    const row = tx.get<Row>('SELECT * FROM finding_exceptions WHERE id = ? AND project_id = ?', id, projectId)
    if (!row) throw new ProjectError(404, 'Exception not found')
    const scope = tx
      .all<{ workflow_id: string }>('SELECT workflow_id FROM finding_exception_scope WHERE exception_id = ?', id)
      .map((r) => r.workflow_id)
    if (decision === 'revoke') {
      if (row.state !== 'approved') throw new ProjectError(400, `Only an approved exception can be revoked, this one is ${row.state}.`)
    } else {
      if (row.state !== 'requested') throw new ProjectError(400, `This request is already ${row.state}.`)
      if (separation && row.requested_by === by)
        throw new ProjectError(403, 'You cannot decide on your own request; another reviewer must.')
    }
    if (decision === 'approve') {
      if (row.expires <= utcDay(now)) throw new ProjectError(400, 'The requested expiry has already passed; ask for a new request.')
      for (const workflow of scope) {
        const finding = tx.get<{ status: string; present: number }>(
          'SELECT status, present FROM finding_occurrences WHERE workflow_id = ?',
          workflow
        )
        if (!finding || finding.present !== 1 || finding.status === 'verified_resolved')
          throw new ProjectError(400, 'A finding in this request is already resolved; ask for a new request.')
      }
      for (const workflow of scope) {
        const from = tx.get<{ status: string }>('SELECT status FROM finding_occurrences WHERE workflow_id = ?', workflow)
          ?.status as FindingStatus
        if (from !== 'accepted_risk') writeStatus(tx, workflow, from, 'accepted_risk', by, `exception ${id}`, now)
      }
    } else if (decision === 'revoke') {
      for (const workflow of scope) {
        const from = tx.get<{ status: string }>('SELECT status FROM finding_occurrences WHERE workflow_id = ?', workflow)
          ?.status as FindingStatus
        if (from === 'accepted_risk') writeStatus(tx, workflow, from, 'open', by, `exception ${id} revoked`, now)
      }
    }
    const state: ExceptionState = decision === 'approve' ? 'approved' : decision === 'reject' ? 'rejected' : 'revoked'
    tx.run(
      'UPDATE finding_exceptions SET state = ?, decided_by = ?, decided_at = ?, decision_note = ? WHERE id = ?',
      state,
      by,
      now,
      note === undefined || note === null ? null : sealField(note, 'finding_exceptions.decision_note', id),
      id
    )
    return toException(tx, tx.get<Row>('SELECT * FROM finding_exceptions WHERE id = ?', id) as Row)
  })
}

/**
 * Ends every approved exception whose expiry day has passed: the exception becomes `expired` and the findings it covered
 * return to `open` (decision by the clock, not a person), so the next gate sees them again. The day comes from the
 * server's UTC clock; nothing a client sends can move it. Safe to call often.
 */
export function sweepExpired(projectId: string, now: number = Date.now()): number {
  const today = utcDay(now)
  return metadataDatabase().transaction((tx) => {
    const due = tx.all<{ id: string }>(
      "SELECT id FROM finding_exceptions WHERE project_id = ? AND state = 'approved' AND expires < ?",
      projectId,
      today
    )
    for (const { id } of due) {
      for (const { workflow_id } of tx.all<{ workflow_id: string }>(
        'SELECT workflow_id FROM finding_exception_scope WHERE exception_id = ?',
        id
      )) {
        const status = tx.get<{ status: string }>('SELECT status FROM finding_occurrences WHERE workflow_id = ?', workflow_id)?.status
        if (status === 'accepted_risk') writeStatus(tx, workflow_id, 'accepted_risk', 'open', 'clock', `exception ${id} expired`, now)
      }
      tx.run(
        "UPDATE finding_exceptions SET state = 'expired', decided_at = COALESCE(decided_at, ?), decision_note = COALESCE(decision_note, 'expired') WHERE id = ?",
        now,
        id
      )
    }
    return due.length
  })
}

export interface ExceptionNotice {
  kind: 'reopened_by_expiry' | 'reopened_by_scope_change' | 'expiring_soon'
  workflowId?: string
  exceptionId: string
  at: number
  summary: string
}

/** The in-app inbox of one person: their findings that an expiry reopened and their own exceptions that are about to end. */
export function exceptionNotices(
  projectId: string,
  who: { id: string; subject: string; groups: readonly string[] },
  now: number = Date.now(),
  soonDays = 14
): ExceptionNotice[] {
  const notices: ExceptionNotice[] = []
  const today = utcDay(now)
  const soon = utcDay(now + soonDays * 86_400_000)
  metadataDatabase().transaction((tx) => {
    const refs: Array<[string, string]> = [
      ['user', who.subject.trim().toLowerCase()],
      ...who.groups.map((group): [string, string] => ['group', group]),
    ]
    for (const [type, ref] of refs) {
      for (const row of tx.all<{ workflow_id: string; to_status: string; changed_at: number; note: string | null }>(
        `SELECT h.workflow_id, h.to_status, h.changed_at, h.note FROM finding_status_history h JOIN finding_occurrences o ON o.workflow_id = h.workflow_id
         WHERE o.project_id = ? AND o.owner_type = ? AND o.owner_ref = ? AND h.changed_by = 'clock' AND h.changed_at > ? ORDER BY h.changed_at DESC LIMIT 50`,
        projectId,
        type,
        ref,
        now - 30 * 86_400_000
      )) {
        const exceptionId = /exception (\S+)/.exec(row.note ?? '')?.[1] ?? ''
        notices.push({
          kind: 'reopened_by_expiry',
          workflowId: row.workflow_id,
          exceptionId,
          at: row.changed_at,
          summary: 'An accepted risk expired, so this finding is open again.',
        })
      }
      for (const row of tx.all<{ workflow_id: string; changed_at: number; note: string | null }>(
        `SELECT h.workflow_id, h.changed_at, h.note FROM finding_status_history h JOIN finding_occurrences o ON o.workflow_id = h.workflow_id
         WHERE o.project_id = ? AND o.owner_type = ? AND o.owner_ref = ? AND h.changed_by = 'rereview' AND h.changed_at > ? ORDER BY h.changed_at DESC LIMIT 50`,
        projectId,
        type,
        ref,
        now - 30 * 86_400_000
      )) {
        const exceptionId = /exception (\S+)/.exec(row.note ?? '')?.[1] ?? ''
        notices.push({
          kind: 'reopened_by_scope_change',
          workflowId: row.workflow_id,
          exceptionId,
          at: row.changed_at,
          summary: 'The finding moved to another place, so its accepted risk needs a new review.',
        })
      }
    }
    for (const row of tx.all<{ id: string; expires: string }>(
      "SELECT id, expires FROM finding_exceptions WHERE project_id = ? AND state = 'approved' AND requested_by = ? AND expires >= ? AND expires <= ? ORDER BY expires",
      projectId,
      who.id,
      today,
      soon
    ))
      notices.push({
        kind: 'expiring_soon',
        exceptionId: row.id,
        at: now,
        summary: `Your exception ends on ${row.expires}. Request a new one before then if the risk remains.`,
      })
  })
  return notices.sort((a, b) => b.at - a.at)
}
