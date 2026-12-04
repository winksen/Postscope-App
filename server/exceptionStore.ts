import { randomUUID } from 'node:crypto'
import { EXCEPTION_STATES, validateExceptionRequest, type ExceptionRequestInput, type ExceptionState } from '../src/lib/exceptionRequest'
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
    justification: row.justification,
    expires: row.expires,
    attachments: JSON.parse(row.attachments) as string[],
    requestedBy: row.requested_by,
    requestedAt: row.requested_at,
    ...(row.decided_by ? { decidedBy: row.decided_by } : {}),
    ...(row.decided_at !== null ? { decidedAt: row.decided_at } : {}),
    ...(row.decision_note ? { decisionNote: row.decision_note } : {}),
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
      request.justification,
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
