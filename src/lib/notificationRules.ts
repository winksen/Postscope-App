import { sha256Hex } from './sha256'

/**
 * What a person is told, when, and how often. A notice is a fact about the project (a finding was assigned to you, a new
 * critical finding exists, an exception is about to end, a delivery failed). Preferences decide whether it is shown
 * now, held for a digest, or not shown; they never change the fact, and they never touch the audit log, which records
 * the underlying changes whatever anyone chose to be told about.
 */
export const NOTICE_CATEGORIES = ['owner_mention', 'new_critical', 'expiring_exception', 'delivery_failure'] as const
export type NoticeCategory = (typeof NOTICE_CATEGORIES)[number]

export const CATEGORY_LABELS: Record<NoticeCategory, string> = {
  owner_mention: 'A finding was assigned to you or your team',
  new_critical: 'A new critical finding appeared',
  expiring_exception: 'An exception is ending or has ended',
  delivery_failure: 'A delivery to an integration failed',
}

export const DIGEST_MODES = ['off', 'daily', 'weekly'] as const
export type DigestMode = (typeof DIGEST_MODES)[number]

export interface NotificationPreferences {
  categories: Record<NoticeCategory, boolean>
  /** `off`: notices appear as they happen. `daily` and `weekly`: they are held and delivered together, once per period. */
  digest: DigestMode
  /** Notices that arrive in this window are held for the digest instead of shown. Times are `HH:MM` in the offset given. */
  quiet?: { start: string; end: string; utcOffsetMinutes: number }
}

export const DEFAULT_PREFERENCES: NotificationPreferences = {
  categories: { owner_mention: true, new_critical: false, expiring_exception: true, delivery_failure: true },
  digest: 'off',
}

export interface Notice {
  category: NoticeCategory
  /** What the notice is about: a finding reference, an exception id, a destination. Never a value. */
  subject: string
  /** The state that makes it worth saying again. The same subject in the same state is the same notice. */
  state: string
  summary: string
  at: number
}

/** Identity of a notice. An unchanged scan produces the same keys, so it produces no repeat. */
export function dedupeKey(notice: Pick<Notice, 'category' | 'subject' | 'state'>): string {
  return sha256Hex(`${notice.category}|${notice.subject}|${notice.state}`).slice(0, 32)
}

const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/

export function validatePreferences(input: unknown): { ok: true; value: NotificationPreferences } | { ok: false; problem: string } {
  if (typeof input !== 'object' || input === null || Array.isArray(input))
    return { ok: false, problem: 'The preferences must be an object.' }
  const record = input as Record<string, unknown>
  for (const key of Object.keys(record))
    if (!['categories', 'digest', 'quiet'].includes(key)) return { ok: false, problem: `The field "${key.slice(0, 40)}" is not allowed.` }
  const categories = { ...DEFAULT_PREFERENCES.categories }
  if (record.categories !== undefined) {
    if (typeof record.categories !== 'object' || record.categories === null || Array.isArray(record.categories))
      return { ok: false, problem: 'categories must be an object.' }
    for (const [key, value] of Object.entries(record.categories)) {
      if (!(NOTICE_CATEGORIES as readonly string[]).includes(key))
        return { ok: false, problem: `The category "${key.slice(0, 40)}" is not known.` }
      if (typeof value !== 'boolean') return { ok: false, problem: `The category ${key} must be true or false.` }
      categories[key as NoticeCategory] = value
    }
  }
  const digest = record.digest ?? 'off'
  if (!(DIGEST_MODES as readonly unknown[]).includes(digest)) return { ok: false, problem: 'digest must be off, daily or weekly.' }
  const value: NotificationPreferences = { categories, digest: digest as DigestMode }
  if (record.quiet !== undefined && record.quiet !== null) {
    const quiet = record.quiet as Record<string, unknown>
    if (typeof quiet !== 'object' || Array.isArray(quiet)) return { ok: false, problem: 'quiet must be an object.' }
    for (const key of Object.keys(quiet))
      if (!['start', 'end', 'utcOffsetMinutes'].includes(key))
        return { ok: false, problem: `The quiet field "${key.slice(0, 40)}" is not allowed.` }
    if (typeof quiet.start !== 'string' || !TIME.test(quiet.start) || typeof quiet.end !== 'string' || !TIME.test(quiet.end))
      return { ok: false, problem: 'quiet start and end must be HH:MM.' }
    if (quiet.start === quiet.end) return { ok: false, problem: 'quiet start and end must differ.' }
    const offset = quiet.utcOffsetMinutes ?? 0
    if (typeof offset !== 'number' || !Number.isInteger(offset) || offset < -720 || offset > 840)
      return { ok: false, problem: 'utcOffsetMinutes must be a whole number between -720 and 840.' }
    value.quiet = { start: quiet.start, end: quiet.end, utcOffsetMinutes: offset }
  }
  return { ok: true, value }
}

const minutes = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3))

/** True when `now` falls inside the person's quiet window. A window that ends before it starts crosses midnight. */
export function inQuietPeriod(preferences: NotificationPreferences, now: number): boolean {
  if (!preferences.quiet) return false
  const { start, end, utcOffsetMinutes } = preferences.quiet
  const local = (((Math.floor(now / 60_000) + utcOffsetMinutes) % 1440) + 1440) % 1440
  const from = minutes(start)
  const to = minutes(end)
  return from < to ? local >= from && local < to : local >= from || local < to
}

export type Routing = { route: 'skip'; reason: string } | { route: 'now' } | { route: 'digest'; reason: string }

/** Where a notice goes for one person: dropped (they turned the category off), shown now, or held for the digest. */
export function routeNotice(preferences: NotificationPreferences, notice: Pick<Notice, 'category'>, now: number): Routing {
  if (!preferences.categories[notice.category]) return { route: 'skip', reason: 'the category is turned off' }
  if (preferences.digest !== 'off') return { route: 'digest', reason: `held for the ${preferences.digest} digest` }
  if (inQuietPeriod(preferences, now)) return { route: 'digest', reason: 'held during quiet hours' }
  return { route: 'now' }
}

export const DIGEST_PERIOD_MS: Record<Exclude<DigestMode, 'off'>, number> = { daily: 86_400_000, weekly: 7 * 86_400_000 }
export const MAX_DIGEST_LINES = 25

export interface Digest {
  projectId: string
  counts: Record<NoticeCategory, number>
  total: number
  lines: string[]
  /** How many notices did not fit in `lines`. */
  more: number
}

/** One digest for one project. It holds only that project's notices, as short lines. Returns null when there is nothing to say. */
export function buildDigest(projectId: string, notices: readonly Notice[]): Digest | null {
  if (notices.length === 0) return null
  const counts = Object.fromEntries(NOTICE_CATEGORIES.map((category) => [category, 0])) as Record<NoticeCategory, number>
  for (const notice of notices) counts[notice.category] += 1
  const ordered = [...notices].sort((a, b) => NOTICE_CATEGORIES.indexOf(a.category) - NOTICE_CATEGORIES.indexOf(b.category) || b.at - a.at)
  return {
    projectId,
    counts,
    total: notices.length,
    lines: ordered.slice(0, MAX_DIGEST_LINES).map((notice) => `${CATEGORY_LABELS[notice.category]}: ${notice.summary}`),
    more: Math.max(0, ordered.length - MAX_DIGEST_LINES),
  }
}

/** When a person with a digest setting is next due one, given when the last was delivered. */
export function digestDue(mode: DigestMode, lastDeliveredAt: number | null, now: number): boolean {
  if (mode === 'off') return false
  return lastDeliveredAt === null || now - lastDeliveredAt >= DIGEST_PERIOD_MS[mode]
}

/** Which event types a project forwards to its webhook destinations. Empty means all of them. */
export function webhookAllows(types: readonly string[], eventType: string): boolean {
  return types.length === 0 || types.includes(eventType)
}
