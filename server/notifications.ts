import { RULES, isRuleId } from '../src/lib/rules'
import { EVENT_TYPES, type IntegrationEvent } from '../src/lib/integrationEvents'
import {
  buildDigest,
  dedupeKey,
  DEFAULT_PREFERENCES,
  digestDue,
  inQuietPeriod,
  routeNotice,
  validatePreferences,
  webhookAllows,
  type Digest,
  type Notice,
  type NoticeCategory,
  type NotificationPreferences,
} from '../src/lib/notificationRules'
import type { Actor } from './identity'
import { exceptionNotices } from './exceptionStore'
import type { Tx } from './metadataStore'
import { enqueueEvent } from './outboxStore'
import { assignedTo } from './occurrenceStore'
import { ProjectError, metadataDatabase, roleIn, type ProjectRole } from './projectStore'

/**
 * Notices for the people of a project. `evaluate` finds what is new for one person, drops what they turned off, shows what
 * is due now and holds what belongs in a digest or arrived in quiet hours. A notice is remembered once it has been handled,
 * so an unchanged scan, which yields the same notices, says nothing again. Membership is checked when a notice is evaluated
 * or a digest is built, so a member who was revoked gets nothing more from the project. Preferences change only what is
 * shown: the audit log and the findings themselves are not read or written here.
 */
const MAX_SHOWN_PER_EVALUATION = 20
const LEDGER_RETENTION_MS = 90 * 86_400_000

interface PrefRow {
  prefs: string
  last_digest_at: number | null
}

export function getPreferences(projectId: string, actorId: string): { preferences: NotificationPreferences; lastDigestAt: number | null } {
  const row = metadataDatabase().transaction((tx) =>
    tx.get<PrefRow>('SELECT prefs, last_digest_at FROM notification_preferences WHERE project_id = ? AND actor_id = ?', projectId, actorId)
  )
  if (!row) return { preferences: structuredClone(DEFAULT_PREFERENCES), lastDigestAt: null }
  const checked = validatePreferences(JSON.parse(row.prefs))
  return { preferences: checked.ok ? checked.value : structuredClone(DEFAULT_PREFERENCES), lastDigestAt: row.last_digest_at }
}

/** People set their own preferences only; the caller passes the actor's own id. */
export function setPreferences(projectId: string, actorId: string, input: unknown, now: number = Date.now()): NotificationPreferences {
  const checked = validatePreferences(input)
  if (!checked.ok) throw new ProjectError(400, checked.problem)
  metadataDatabase().transaction((tx) =>
    tx.run(
      `INSERT INTO notification_preferences (project_id, actor_id, prefs, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(project_id, actor_id) DO UPDATE SET prefs = excluded.prefs, updated_at = excluded.updated_at`,
      projectId,
      actorId,
      JSON.stringify(checked.value),
      now
    )
  )
  return checked.value
}

/** Everything that could be said to this person now. Summaries are fixed sentences built from the rule catalog, never from values. */
export function candidatesFor(projectId: string, actor: Actor, role: ProjectRole, now: number): Notice[] {
  const notices: Notice[] = []
  for (const found of assignedTo(projectId, actor)) {
    const title = isRuleId(found.ruleId) ? RULES[found.ruleId].title : found.ruleId
    notices.push({
      category: 'owner_mention',
      subject: found.workflowId,
      state: `owner:${found.owner?.type === 'group' ? found.owner.group : found.owner?.subject}`,
      summary: `${title} is assigned to you or your team.`,
      at: now,
    })
  }
  for (const notice of exceptionNotices(projectId, actor, now))
    notices.push({
      category: 'expiring_exception',
      subject: notice.exceptionId || notice.workflowId || 'exception',
      // The expiring notice is stamped with the time it was asked for, so its state must not use that time.
      state: notice.kind === 'expiring_soon' ? 'expiring_soon' : `${notice.kind}:${notice.at}`,
      summary: notice.summary,
      at: notice.at,
    })
  if (role === 'admin' || role === 'reviewer') {
    const rows = metadataDatabase().transaction((tx) =>
      tx.all<{ workflow_id: string; rule_id: string; first_revision: number }>(
        'SELECT workflow_id, rule_id, first_revision FROM finding_occurrences WHERE project_id = ? AND present = 1 ORDER BY first_revision DESC, workflow_id LIMIT 500',
        projectId
      )
    )
    for (const row of rows) {
      if (!isRuleId(row.rule_id) || RULES[row.rule_id].severity !== 'critical') continue
      notices.push({
        category: 'new_critical',
        subject: row.workflow_id,
        state: `rev:${row.first_revision}`,
        summary: `A critical finding was raised: ${RULES[row.rule_id].title}.`,
        at: now,
      })
    }
  }
  if (role === 'admin') {
    for (const row of metadataDatabase().transaction((tx) =>
      tx.all<{ id: string; destination: string; event_type: string; updated_at: number }>(
        "SELECT id, destination, event_type, updated_at FROM outbox WHERE project_id = ? AND state = 'dead' ORDER BY updated_at DESC LIMIT 20",
        projectId
      )
    ))
      notices.push({
        category: 'delivery_failure',
        subject: row.destination,
        state: `dead:${row.id}`,
        summary: `A ${row.event_type} event could not be delivered to ${row.destination}. See the integration for the reason.`,
        at: row.updated_at,
      })
  }
  return notices
}

export interface Evaluation {
  /** To show now. */
  shown: Notice[]
  /** How many are waiting for a digest or for quiet hours to end. */
  held: number
}

const heldRows = (tx: Tx, projectId: string, actorId: string) =>
  tx.all<{ dedupe_key: string; category: string; summary: string; notice_at: number }>(
    "SELECT dedupe_key, category, summary, notice_at FROM notification_ledger WHERE project_id = ? AND actor_id = ? AND state = 'held' ORDER BY notice_at DESC",
    projectId,
    actorId
  )

/** Handles what is new for one person. Safe to call as often as wanted: a notice already handled is not handled again. */
export async function evaluate(projectId: string, actor: Actor, now: number = Date.now()): Promise<Evaluation> {
  const role = await roleIn(actor, projectId)
  if (!role) return { shown: [], held: 0 }
  const { preferences } = getPreferences(projectId, actor.id)
  const candidates = candidatesFor(projectId, actor, role, now)
  return metadataDatabase().transaction((tx) => {
    const shown: Notice[] = []
    for (const notice of candidates) {
      const key = dedupeKey(notice)
      if (
        tx.get(
          'SELECT 1 AS seen FROM notification_ledger WHERE project_id = ? AND actor_id = ? AND dedupe_key = ?',
          projectId,
          actor.id,
          key
        )
      )
        continue
      const routing = routeNotice(preferences, notice, now)
      if (routing.route === 'skip') continue
      const asShown = routing.route === 'now' && shown.length < MAX_SHOWN_PER_EVALUATION
      tx.run(
        'INSERT INTO notification_ledger (project_id, actor_id, dedupe_key, category, summary, notice_at, state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        projectId,
        actor.id,
        key,
        notice.category,
        notice.summary,
        notice.at,
        asShown ? 'shown' : 'held',
        now
      )
      if (asShown) shown.push(notice)
    }
    // Held only because of quiet hours: show them once the quiet period is over, when no digest is wanted.
    if (preferences.digest === 'off' && !inQuietPeriod(preferences, now)) {
      for (const row of heldRows(tx, projectId, actor.id)) {
        if (shown.length >= MAX_SHOWN_PER_EVALUATION) break
        tx.run(
          "UPDATE notification_ledger SET state = 'shown' WHERE project_id = ? AND actor_id = ? AND dedupe_key = ?",
          projectId,
          actor.id,
          row.dedupe_key
        )
        shown.push({ category: row.category as NoticeCategory, subject: '', state: '', summary: row.summary, at: row.notice_at })
      }
    }
    tx.run('DELETE FROM notification_ledger WHERE created_at < ?', now - LEDGER_RETENTION_MS)
    return { shown, held: heldRows(tx, projectId, actor.id).length }
  })
}

/**
 * The digest for one person in one project: what was held for them, once. It is built only while they are still a member,
 * only from that project, and is empty (null) when there is nothing to say. A revoked member's held notices are removed and
 * nothing is returned. With `onlyIfDue` the digest is built only when their period has passed.
 */
export async function digestFor(
  projectId: string,
  actor: Actor,
  options: { now?: number; onlyIfDue?: boolean } = {}
): Promise<Digest | null> {
  const now = options.now ?? Date.now()
  const role = await roleIn(actor, projectId)
  if (!role) {
    metadataDatabase().transaction((tx) => {
      tx.run('DELETE FROM notification_ledger WHERE project_id = ? AND actor_id = ?', projectId, actor.id)
      tx.run('DELETE FROM notification_preferences WHERE project_id = ? AND actor_id = ?', projectId, actor.id)
    })
    return null
  }
  const { preferences, lastDigestAt } = getPreferences(projectId, actor.id)
  if (options.onlyIfDue && !digestDue(preferences.digest, lastDigestAt, now)) return null
  return metadataDatabase().transaction((tx) => {
    const rows = heldRows(tx, projectId, actor.id)
    const digest = buildDigest(
      projectId,
      rows.map((row) => ({ category: row.category as NoticeCategory, subject: '', state: '', summary: row.summary, at: row.notice_at }))
    )
    if (!digest) return null
    tx.run(
      "UPDATE notification_ledger SET state = 'digested' WHERE project_id = ? AND actor_id = ? AND state = 'held'",
      projectId,
      actor.id
    )
    tx.run(
      `INSERT INTO notification_preferences (project_id, actor_id, prefs, last_digest_at, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(project_id, actor_id) DO UPDATE SET last_digest_at = excluded.last_digest_at`,
      projectId,
      actor.id,
      JSON.stringify(preferences),
      now,
      now
    )
    return digest
  })
}

export function getWebhookTypes(projectId: string): string[] {
  const row = metadataDatabase().transaction((tx) =>
    tx.get<{ webhook_types: string }>('SELECT webhook_types FROM notification_project_settings WHERE project_id = ?', projectId)
  )
  return row ? (JSON.parse(row.webhook_types) as string[]) : []
}

/** Project administrators choose which event types go to the project's webhook destinations. An empty list means all. */
export function setWebhookTypes(projectId: string, types: unknown, by: string, now: number = Date.now()): string[] {
  if (!Array.isArray(types) || types.some((type) => !(EVENT_TYPES as readonly unknown[]).includes(type)))
    throw new ProjectError(400, `Event types must be a list of: ${EVENT_TYPES.join(', ')}.`)
  const unique = [...new Set(types as string[])]
  metadataDatabase().transaction((tx) =>
    tx.run(
      `INSERT INTO notification_project_settings (project_id, webhook_types, updated_by, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(project_id) DO UPDATE SET webhook_types = excluded.webhook_types, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
      projectId,
      JSON.stringify(unique),
      by,
      now
    )
  )
  return unique
}

/**
 * Queues an event for every destination of its project, inside the transaction of the change it announces, when the
 * project forwards that type. The same event queued again (an unchanged scan) is kept once by the outbox, so it is not
 * sent again. Returns how many destinations it was queued for.
 */
export function emitProjectEvent(tx: Tx, event: IntegrationEvent, now: number = Date.now()): number {
  const row = tx.get<{ webhook_types: string }>(
    'SELECT webhook_types FROM notification_project_settings WHERE project_id = ?',
    event.projectId
  )
  if (!webhookAllows(row ? (JSON.parse(row.webhook_types) as string[]) : [], event.type)) return 0
  let queued = 0
  for (const destination of tx.all<{ id: string }>('SELECT id FROM integration_destinations WHERE project_id = ?', event.projectId))
    if (enqueueEvent(tx, { event, destination: destination.id, now }).created) queued += 1
  return queued
}
