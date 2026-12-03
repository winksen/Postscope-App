import { FINDING_STATUSES, isFindingStatus, type FindingStatus } from './findingLifecycle'
import { RULES } from './rules'
import type { Severity } from './severity'

/**
 * A query over the findings of a project: who owns them, their human status, severity, rule, and the presets of the
 * shared inbox (new, unowned, overdue). The same object is a saved view, a deep link and the server filter, so a view
 * opened after a fresh sign-in gives the same authorized result.
 */
export const INBOX_PRESETS = ['new', 'unowned', 'overdue'] as const
export type InboxPreset = (typeof INBOX_PRESETS)[number]

export interface InboxQuery {
  /** `me` is the caller and their teams, `none` the unowned ones, otherwise a person or a team. */
  owner?: 'me' | 'none' | { subject: string } | { group: string }
  status?: FindingStatus[]
  severity?: Severity[]
  rule?: string[]
  preset?: InboxPreset
  collection?: string
}

const SEVERITIES: Severity[] = ['critical', 'warning', 'info']

export function parseInboxQuery(input: unknown): InboxQuery {
  if (input === undefined || input === null) return {}
  if (typeof input !== 'object' || Array.isArray(input)) throw new Error('The query must be an object.')
  const raw = input as Record<string, unknown>
  const known = new Set(['owner', 'status', 'severity', 'rule', 'preset', 'collection'])
  for (const key of Object.keys(raw)) if (!known.has(key)) throw new Error(`Unknown filter "${key}".`)
  const query: InboxQuery = {}
  if (raw.owner !== undefined) {
    const owner = raw.owner as { subject?: unknown; group?: unknown } | string
    if (owner === 'me' || owner === 'none') query.owner = owner
    else if (typeof owner === 'object' && owner && typeof owner.subject === 'string' && owner.subject.trim() && owner.subject.length <= 190)
      query.owner = { subject: owner.subject.trim().toLowerCase() }
    else if (typeof owner === 'object' && owner && typeof owner.group === 'string' && owner.group.trim() && owner.group.length <= 128)
      query.owner = { group: owner.group.trim() }
    else throw new Error('owner must be "me", "none", a person or a team.')
  }
  const list = (value: unknown, name: string): unknown[] => {
    if (!Array.isArray(value) || value.length === 0 || value.length > 50) throw new Error(`${name} must be a short list.`)
    return value
  }
  if (raw.status !== undefined) {
    const items = list(raw.status, 'status')
    if (!items.every(isFindingStatus)) throw new Error(`status must be among ${FINDING_STATUSES.join(', ')}.`)
    query.status = [...new Set(items)] as FindingStatus[]
  }
  if (raw.severity !== undefined) {
    const items = list(raw.severity, 'severity')
    if (!items.every((item) => SEVERITIES.includes(item as Severity))) throw new Error('severity must be critical, warning or info.')
    query.severity = [...new Set(items)] as Severity[]
  }
  if (raw.rule !== undefined) {
    const items = list(raw.rule, 'rule')
    if (!items.every((item) => typeof item === 'string' && item.length <= 64)) throw new Error('rule must be a list of rule ids.')
    query.rule = [...new Set(items)] as string[]
  }
  if (raw.preset !== undefined) {
    if (!(INBOX_PRESETS as readonly unknown[]).includes(raw.preset)) throw new Error(`preset must be among ${INBOX_PRESETS.join(', ')}.`)
    query.preset = raw.preset as InboxPreset
  }
  if (raw.collection !== undefined) {
    if (typeof raw.collection !== 'string' || !/^[a-z0-9-]{1,64}$/i.test(raw.collection))
      throw new Error('collection must be a collection id.')
    query.collection = raw.collection.toLowerCase()
  }
  return query
}

/** What a saved view refers to that no longer exists, so the person can fix it instead of seeing an unexplained empty list. */
export function staleParts(query: InboxQuery, members: readonly { subject?: string; group?: string }[]): string[] {
  const problems: string[] = []
  for (const rule of query.rule ?? [])
    if (!Object.prototype.hasOwnProperty.call(RULES, rule)) problems.push(`the rule ${rule} no longer exists`)
  const owner = query.owner
  if (owner && typeof owner === 'object') {
    const found =
      'subject' in owner
        ? members.some((member) => !member.group && member.subject === owner.subject)
        : members.some((member) => member.group === owner.group)
    if (!found) problems.push(`${'subject' in owner ? owner.subject : owner.group} is no longer a member of the project`)
  }
  return problems
}

/** A deep link query string for the inbox, e.g. `owner=me&status=open,in_progress`. */
export function inboxQueryToParams(query: InboxQuery): URLSearchParams {
  const params = new URLSearchParams()
  if (query.owner)
    params.set(
      'owner',
      typeof query.owner === 'string'
        ? query.owner
        : 'subject' in query.owner
          ? `user:${query.owner.subject}`
          : `group:${query.owner.group}`
    )
  if (query.status) params.set('status', query.status.join(','))
  if (query.severity) params.set('severity', query.severity.join(','))
  if (query.rule) params.set('rule', query.rule.join(','))
  if (query.preset) params.set('preset', query.preset)
  if (query.collection) params.set('collection', query.collection)
  return params
}

export function inboxQueryFromParams(params: URLSearchParams): InboxQuery {
  const raw: Record<string, unknown> = {}
  const owner = params.get('owner')
  if (owner)
    raw.owner = owner.startsWith('user:') ? { subject: owner.slice(5) } : owner.startsWith('group:') ? { group: owner.slice(6) } : owner
  for (const key of ['status', 'severity', 'rule'] as const) {
    const value = params.get(key)
    if (value) raw[key] = value.split(',').filter(Boolean)
  }
  for (const key of ['preset', 'collection'] as const) {
    const value = params.get(key)
    if (value) raw[key] = value
  }
  return parseInboxQuery(raw)
}
