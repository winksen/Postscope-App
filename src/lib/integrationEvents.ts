import { canonicalJson } from './canonicalJson'
import { containsSecretPattern, isSensitiveKey } from './secretPatterns'
import { sha256Hex } from './sha256'
import type { Severity } from './severity'

/**
 * The contract for events PostScope sends to other systems (webhooks, issue trackers). An event says that something
 * changed and where to look; it never carries what was found. There are no request or response bodies, no header
 * values, no evidence previews and no tokens: the receiver follows `link` and signs in to see more.
 *
 * The shape is closed. Every field has a pattern and a length limit, and an unknown field is refused rather than
 * ignored, so adding data to an event is a visible change to this file and to the version.
 */
export const EVENT_SCHEMA_VERSION = 1
export const SUPPORTED_EVENT_VERSIONS: readonly number[] = [1]
export const MAX_EVENT_BYTES = 4096

export const EVENT_TYPES = [
  'finding.opened',
  'finding.status_changed',
  'finding.resolved',
  'review.requested',
  'review.decided',
  'integration.test',
] as const
export type EventType = (typeof EVENT_TYPES)[number]
export const ACTOR_KINDS = ['user', 'service', 'system'] as const
export const SUBJECT_KINDS = ['finding', 'review', 'integration'] as const

export interface EventActor {
  kind: (typeof ACTOR_KINDS)[number]
  /** An opaque id (a user id, a service token name or `postscope`), never an address or a display name. */
  id: string
}

export interface EventSubject {
  kind: (typeof SUBJECT_KINDS)[number]
  ruleId?: string
  severity?: Severity
  /** The occurrence fingerprint (64 hex): a reference to one place a rule fired, not its content. */
  occurrence?: string
  collectionId?: string
  reviewId?: string
  /** The destination a connection test was sent to. */
  destinationId?: string
}

export interface IntegrationEvent {
  schemaVersion: typeof EVENT_SCHEMA_VERSION
  /** Stable across redeliveries: `evt_` and 32 hex characters derived from the type, project and source change. */
  eventId: string
  type: EventType
  occurredAt: string
  projectId: string
  actor: EventActor
  subject: EventSubject
  change?: { from?: string; to: string }
  /** A path inside PostScope, never a full address and never a query string. */
  link?: string
}

const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/
const RULE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/
const STATE = /^[a-z][a-z_]{0,31}$/
const FINGERPRINT = /^[0-9a-f]{64}$/
const EVENT_ID = /^evt_[0-9a-f]{32}$/
const LINK = /^\/[A-Za-z0-9/_.-]{0,199}$/
const SEVERITIES: readonly string[] = ['critical', 'warning', 'info']
const TOP = ['schemaVersion', 'eventId', 'type', 'occurredAt', 'projectId', 'actor', 'subject', 'change', 'link']

export type EventValidation = { ok: true; event: IntegrationEvent } | { ok: false; problems: string[] }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function closed(value: Record<string, unknown>, allowed: readonly string[], where: string, problems: string[]) {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) problems.push(`${where}: the field "${key.slice(0, 40)}" is not part of the contract`)
    else if (isSensitiveKey(key)) problems.push(`${where}: the field "${key}" looks like a credential`)
  }
}

function text(value: unknown, pattern: RegExp, where: string, problems: string[], optional = false): string | undefined {
  if (value === undefined && optional) return undefined
  if (typeof value !== 'string' || !pattern.test(value)) {
    problems.push(`${where} is missing or not in the allowed format`)
    return undefined
  }
  return value
}

/** Checks an event against the contract. Used before an event is stored or sent, and by receivers. */
export function validateEvent(input: unknown): EventValidation {
  const problems: string[] = []
  if (!isRecord(input)) return { ok: false, problems: ['the event must be an object'] }
  if (!SUPPORTED_EVENT_VERSIONS.includes(input.schemaVersion as number))
    return {
      ok: false,
      problems: [
        `schemaVersion ${String(input.schemaVersion).slice(0, 20)} is not supported (supported: ${SUPPORTED_EVENT_VERSIONS.join(', ')})`,
      ],
    }
  closed(input, TOP, 'event', problems)
  text(input.eventId, EVENT_ID, 'eventId', problems)
  if (!(EVENT_TYPES as readonly unknown[]).includes(input.type)) problems.push('type is not a known event type')
  const at = typeof input.occurredAt === 'string' ? Date.parse(input.occurredAt) : NaN
  if (Number.isNaN(at) || new Date(at).toISOString() !== input.occurredAt) problems.push('occurredAt must be an ISO 8601 UTC time')
  text(input.projectId, ID, 'projectId', problems)

  if (!isRecord(input.actor)) problems.push('actor is required')
  else {
    closed(input.actor, ['kind', 'id'], 'actor', problems)
    if (!(ACTOR_KINDS as readonly unknown[]).includes(input.actor.kind)) problems.push('actor.kind is not allowed')
    text(input.actor.id, ID, 'actor.id', problems)
  }

  if (!isRecord(input.subject)) problems.push('subject is required')
  else {
    const subject = input.subject
    closed(subject, ['kind', 'ruleId', 'severity', 'occurrence', 'collectionId', 'reviewId', 'destinationId'], 'subject', problems)
    if (!(SUBJECT_KINDS as readonly unknown[]).includes(subject.kind)) problems.push('subject.kind is not allowed')
    text(subject.ruleId, RULE, 'subject.ruleId', problems, true)
    if (subject.severity !== undefined && !SEVERITIES.includes(subject.severity as string)) problems.push('subject.severity is not allowed')
    text(subject.occurrence, FINGERPRINT, 'subject.occurrence', problems, true)
    text(subject.collectionId, ID, 'subject.collectionId', problems, true)
    text(subject.reviewId, ID, 'subject.reviewId', problems, true)
    text(subject.destinationId, ID, 'subject.destinationId', problems, true)
    if (subject.kind === 'finding' && (!subject.ruleId || !subject.occurrence))
      problems.push('a finding event needs subject.ruleId and subject.occurrence')
    if (subject.kind === 'review' && !subject.reviewId) problems.push('a review event needs subject.reviewId')
    if (subject.kind === 'integration' && !subject.destinationId) problems.push('an integration event needs subject.destinationId')
  }

  if (input.change !== undefined) {
    if (!isRecord(input.change)) problems.push('change must be an object')
    else {
      closed(input.change, ['from', 'to'], 'change', problems)
      text(input.change.from, STATE, 'change.from', problems, true)
      text(input.change.to, STATE, 'change.to', problems)
    }
  }
  text(input.link, LINK, 'link', problems, true)

  // Belt and braces: whatever the patterns allowed, nothing that looks like a credential leaves.
  const walk = (value: unknown, where: string) => {
    if (typeof value === 'string' && containsSecretPattern(value)) problems.push(`${where} contains something that looks like a credential`)
    else if (isRecord(value)) for (const [key, inner] of Object.entries(value)) walk(inner, `${where}.${key.slice(0, 40)}`)
  }
  walk(input, 'event')
  if (problems.length > 0) return { ok: false, problems }
  return { ok: true, event: input as unknown as IntegrationEvent }
}

export interface BuildEventInput {
  type: EventType
  occurredAt: Date | string
  projectId: string
  actor: EventActor
  subject: EventSubject
  change?: { from?: string; to: string }
  link?: string
  /** Identifies the change that caused the event (a status record id, a review id and decision). The same change always gives the same event id. */
  sourceKey: string
}

/** The id of an event: the same change in the same project always gives the same id, so a redelivery is recognisable. */
export function eventIdFor(type: EventType, projectId: string, sourceKey: string): string {
  return `evt_${sha256Hex(`${type}|${projectId}|${sourceKey}`).slice(0, 32)}`
}

export function buildEvent(input: BuildEventInput): EventValidation {
  const occurredAt = input.occurredAt instanceof Date ? input.occurredAt.toISOString() : input.occurredAt
  const candidate: Record<string, unknown> = {
    schemaVersion: EVENT_SCHEMA_VERSION,
    eventId: eventIdFor(input.type, input.projectId, input.sourceKey),
    type: input.type,
    occurredAt,
    projectId: input.projectId,
    actor: input.actor,
    subject: input.subject,
    ...(input.change ? { change: input.change } : {}),
    ...(input.link ? { link: input.link } : {}),
  }
  return validateEvent(candidate)
}

/** The bytes that are stored and sent: canonical, so the same event is always the same bytes. */
export function serializeEvent(event: IntegrationEvent): string {
  return canonicalJson(event)
}

/** For receivers and for reading the outbox back: size limit, JSON, version and shape. */
export function parseEvent(raw: string): EventValidation {
  if (new TextEncoder().encode(raw).length > MAX_EVENT_BYTES)
    return { ok: false, problems: [`the event is larger than ${MAX_EVENT_BYTES} bytes`] }
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return { ok: false, problems: ['the event is not valid JSON'] }
  }
  return validateEvent(value)
}
