import { NoteError, parseReference, sanitizeNote } from './remediationNote'
import { parseDueDate } from './findingOwner'

/**
 * A request to accept the risk of specific findings until a date. A request alone suppresses nothing: the findings stay
 * active in every gate until an independent reviewer approves it. The scope is always an explicit list of finding ids, so
 * a request cannot quietly cover a whole rule or collection, and the expiry is required and bounded.
 */
export const MAX_SCOPE = 20
export const MAX_EXPIRY_DAYS = 365
export const MIN_JUSTIFICATION = 20

export interface ExceptionRequestInput {
  workflowIds?: unknown
  justification?: unknown
  expires?: unknown
  attachments?: unknown
}

export interface ExceptionRequest {
  workflowIds: string[]
  justification: string
  /** Last day the exception is in force, `YYYY-MM-DD`, UTC. */
  expires: string
  attachments: string[]
  redacted: number
}

/** `today` is `YYYY-MM-DD` in UTC from an explicit clock, so the client's time zone never matters. */
export function validateExceptionRequest(input: ExceptionRequestInput, today: string): { request?: ExceptionRequest; problems: string[] } {
  const problems: string[] = []
  const ids: string[] = []
  if (!Array.isArray(input.workflowIds) || input.workflowIds.length === 0)
    problems.push('Name the findings the exception covers (workflowIds).')
  else if (input.workflowIds.length > MAX_SCOPE)
    problems.push(`An exception can cover at most ${MAX_SCOPE} findings; split broader requests.`)
  else
    for (const id of input.workflowIds) {
      if (typeof id !== 'string' || !/^fo1_[0-9a-f]{24}$/.test(id)) problems.push('Every finding id must be a workflow id.')
      else if (!ids.includes(id)) ids.push(id)
    }

  let justification = ''
  let redacted = 0
  try {
    const clean = sanitizeNote(input.justification)
    justification = clean.text
    redacted = clean.redacted
    if (justification.length < MIN_JUSTIFICATION)
      problems.push(`The justification needs at least ${MIN_JUSTIFICATION} characters: say why the risk is acceptable.`)
  } catch (error) {
    problems.push(error instanceof NoteError ? `Justification: ${error.message}` : 'The justification is not valid.')
  }

  let expires = ''
  try {
    const date = parseDueDate(input.expires)
    if (!date) problems.push('An expiry date is required (YYYY-MM-DD).')
    else {
      expires = date
      const days = (Date.parse(`${date}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000
      if (days < 1) problems.push('The expiry must be a future day.')
      else if (days > MAX_EXPIRY_DAYS) problems.push(`The expiry cannot be more than ${MAX_EXPIRY_DAYS} days away.`)
    }
  } catch (error) {
    problems.push(error instanceof Error ? error.message : 'The expiry is not valid.')
  }

  const attachments: string[] = []
  if (input.attachments !== undefined) {
    if (!Array.isArray(input.attachments) || input.attachments.length > 5) problems.push('At most 5 attachment links are allowed.')
    else
      for (const link of input.attachments) {
        try {
          attachments.push(parseReference(link).url)
        } catch (error) {
          problems.push(`Attachment: ${error instanceof Error ? error.message : 'not valid'}`)
        }
      }
  }
  return problems.length ? { problems } : { request: { workflowIds: ids, justification, expires, attachments, redacted }, problems }
}

export const EXCEPTION_STATES = ['requested', 'approved', 'rejected', 'withdrawn', 'revoked', 'expired'] as const
export type ExceptionState = (typeof EXCEPTION_STATES)[number]

/** Only an approved exception that has not reached its expiry day can change a gate. A request never does. */
export function exceptionInForce(state: ExceptionState, expires: string, today: string): boolean {
  return state === 'approved' && today <= expires
}
