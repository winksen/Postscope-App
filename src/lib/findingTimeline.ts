/**
 * The attributable history of one finding. Entries are either observations (what a scan saw, made by the scanner) or
 * decisions (what a person did). Keeping the two apart lets a reviewer see which changes were a person's choice. The
 * timeline holds identifiers, statuses and short sanitized notes only, never evidence values.
 */
export type TimelineKind = 'observation' | 'decision'

export type TimelineType =
  'first_seen' | 'not_found' | 'status' | 'owner' | 'due_date' | 'note' | 'rationale' | 'reference' | 'note_removed'

export interface TimelineEntry {
  at: number
  kind: TimelineKind
  type: TimelineType
  /** The person (actor id) for a decision, `scan` for an observation. */
  actor: string
  /** One line a person can read. */
  summary: string
  revision?: number
  /** A tracker link, for reference entries. */
  url?: string
}

const ORDER: Record<TimelineType, number> = {
  first_seen: 0,
  not_found: 1,
  status: 2,
  owner: 3,
  due_date: 4,
  note: 5,
  rationale: 5,
  reference: 5,
  note_removed: 6,
}

/** Oldest first; entries at the same moment keep a stable, meaningful order. */
export function sortTimeline(entries: TimelineEntry[]): TimelineEntry[] {
  return [...entries].sort((a, b) => a.at - b.at || ORDER[a.type] - ORDER[b.type] || a.summary.localeCompare(b.summary))
}

export function describeOwner(owner: { type: string; ref: string } | null): string {
  return owner ? `${owner.type === 'group' ? 'team' : 'person'} ${owner.ref}` : 'nobody'
}
