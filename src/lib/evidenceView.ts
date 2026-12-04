import type { FindingEvidence } from './auditor'
import type { ParsedRequest } from './parser'
import { sha256Hex } from './sha256'

/**
 * Bounded evidence review (V0.4.34). A finding can have thousands of affected requests, and the audit keeps at most 100
 * evidence entries per finding. The view shows a first page, expands in steps up to a hard render budget, gives every
 * entry a stable anchor and says plainly what is hidden or was never recorded.
 */
export const FIRST_PAGE = 12
export const EXPAND_STEP = 25
/** Most rows ever rendered for one finding, however often the user expands. */
export const RENDER_BUDGET = 200

export interface EvidenceAnchor {
  entry: FindingEvidence
  /** `ev-` plus a short hash of the request id, location and pointer; unchanged when other entries come and go. */
  anchor: string
}

/** Stable, opaque anchor. It does not contain the location text, so a link never carries evidence. */
export function evidenceAnchor(entry: FindingEvidence, duplicate = 0): string {
  const base = sha256Hex(`${entry.requestId ?? ''}|${entry.location}|${entry.pointer ?? ''}`).slice(0, 8)
  return duplicate ? `ev-${base}-${duplicate + 1}` : `ev-${base}`
}

export function anchored(evidence: readonly FindingEvidence[]): EvidenceAnchor[] {
  const seen = new Map<string, number>()
  return evidence.map((entry) => {
    const base = evidenceAnchor(entry)
    const count = seen.get(base) ?? 0
    seen.set(base, count + 1)
    return { entry, anchor: count ? evidenceAnchor(entry, count) : base }
  })
}

export interface EvidenceWindow {
  /** How many entries to render now. */
  shown: number
  /** Entries the user can still reveal (within the render budget). */
  revealable: number
  /** Entries beyond the render budget that can only be reached through a report export. */
  beyondBudget: number
  /** The next expansion size, 0 when nothing more can be revealed. */
  nextStep: number
}

export function evidenceWindow(total: number, requested: number): EvidenceWindow {
  const cap = Math.min(total, RENDER_BUDGET)
  const shown = Math.max(Math.min(FIRST_PAGE, cap), Math.min(requested, cap))
  const revealable = cap - shown
  return { shown, revealable, beyondBudget: Math.max(0, total - cap), nextStep: Math.min(EXPAND_STEP, revealable) }
}

/** How many entries must be shown for the entry with `anchor` to be on screen; null when there is no such entry. */
export function shownToReach(entries: readonly EvidenceAnchor[], anchor: string): number | null {
  const index = entries.findIndex((item) => item.anchor === anchor)
  if (index < 0 || index >= RENDER_BUDGET) return null
  return Math.max(FIRST_PAGE, index + 1)
}

/** One sentence that makes hidden or missing evidence explicit. */
export function evidenceNotice(recorded: number, affected: number, window: EvidenceWindow): string {
  const parts: string[] = [`Showing ${window.shown} of ${recorded} recorded location${recorded === 1 ? '' : 's'}.`]
  if (window.beyondBudget > 0)
    parts.push(`${window.beyondBudget} more cannot be shown here to keep the page responsive; export a report to see every one.`)
  if (affected > recorded)
    parts.push(
      `This finding affects ${affected} request${affected === 1 ? '' : 's'}, but evidence is recorded for at most ${recorded}; the other requests are listed without evidence.`
    )
  return parts.join(' ')
}

/** Method and path of a request for context. Query strings and fragments are dropped, because they can carry credentials. */
export function requestContext(request: ParsedRequest | undefined): string | null {
  if (!request) return null
  const raw = request.url.split(/[?#]/)[0].trim()
  return `${request.method.toUpperCase()} ${raw.length > 120 ? `${raw.slice(0, 117)}...` : raw}`.trim()
}
