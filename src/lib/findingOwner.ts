/**
 * Accountable owners and due dates for tracked findings. An owner is one person (their subject, an email) or a team
 * (an identity provider group), and must be a member of the project. When the owner later leaves the project the
 * finding is shown as unassigned, with the previous owner named, so the work never becomes invisible.
 */
export type FindingOwner = { type: 'user'; subject: string } | { type: 'group'; group: string }
export type OwnerState = 'none' | 'active' | 'unassigned'

const SUBJECT = /^[^\s@]{1,64}@[^\s@]{1,190}$|^[^\s]{1,128}$/

export function parseOwner(input: unknown): FindingOwner | null {
  if (input === null || input === undefined) return null
  const raw = input as { subject?: unknown; group?: unknown }
  if (typeof raw !== 'object') throw new Error('owner must be a person (subject) or a team (group).')
  if (typeof raw.group === 'string' && raw.group.trim()) {
    const group = raw.group.trim()
    if (group.length > 128) throw new Error('The team name is too long.')
    return { type: 'group', group }
  }
  if (typeof raw.subject === 'string' && raw.subject.trim()) {
    const subject = raw.subject.trim().toLowerCase()
    if (!SUBJECT.test(subject)) throw new Error('The person is not a valid subject.')
    return { type: 'user', subject }
  }
  throw new Error('owner must name a person (subject) or a team (group).')
}

/** `YYYY-MM-DD`, a real calendar date. */
export function parseDueDate(input: unknown): string | null {
  if (input === null || input === undefined || input === '') return null
  if (typeof input !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(input)) throw new Error('The due date must be YYYY-MM-DD.')
  const date = new Date(`${input}T00:00:00Z`)
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== input) throw new Error('The due date is not a real date.')
  if (date.getUTCFullYear() < 2000 || date.getUTCFullYear() > 2100) throw new Error('The due date is out of range.')
  return input
}

export interface MemberRef {
  subject?: string
  group?: string
}

/** Whether the owner is still a member of the project. */
export function isMember(owner: FindingOwner, members: readonly MemberRef[]): boolean {
  return members.some((member) =>
    owner.type === 'group' ? member.group === owner.group : !member.group && member.subject === owner.subject
  )
}

export function ownerState(owner: FindingOwner | undefined, members: readonly MemberRef[]): OwnerState {
  if (!owner) return 'none'
  return isMember(owner, members) ? 'active' : 'unassigned'
}

export function ownerLabel(owner: FindingOwner): string {
  return owner.type === 'group' ? owner.group : owner.subject
}

export function ownerMatches(owner: FindingOwner | undefined, who: { subject: string; groups: readonly string[] }): boolean {
  if (!owner) return false
  return owner.type === 'group' ? who.groups.includes(owner.group) : owner.subject === who.subject.trim().toLowerCase()
}

/** A finding is overdue from the day after its due date, in UTC, unless it is already verified resolved. */
export function isOverdue(dueDate: string | undefined, status: string, now: Date = new Date()): boolean {
  return !!dueDate && status !== 'verified_resolved' && now.toISOString().slice(0, 10) > dueDate
}
