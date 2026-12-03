import { canTransition, isFindingStatus, type FindingStatus } from '../src/lib/findingLifecycle'
import { isMember, parseDueDate, parseOwner, type FindingOwner, type MemberRef } from '../src/lib/findingOwner'
import { parseInboxQuery, type InboxQuery } from '../src/lib/inboxQuery'
import { runInbox } from './inboxStore'
import { assignOccurrence, setOccurrenceStatus } from './occurrenceStore'
import { ProjectError, metadataDatabase } from './projectStore'

export const MAX_BULK = 200

export type BulkAction =
  | { type: 'status'; status: FindingStatus; note?: string }
  | { type: 'owner'; owner: FindingOwner | null; dueDate?: string | null; reason?: string }

export interface BulkTarget {
  workflowId: string
  /** What the person saw. A different current value fails that item instead of overwriting a newer change. */
  expectStatus?: string
  expectLastRevision?: number
}

export interface BulkResult {
  workflowId: string
  ok: boolean
  /** Why the item was not (or would not be) changed. */
  reason?: string
}

export interface BulkOutcome {
  dryRun: boolean
  scope: { mode: 'selection' | 'query'; count: number }
  results: BulkResult[]
  applied: number
  failed: number
  /** The failed targets, ready to send again after the person has looked at the reasons. */
  retry: BulkTarget[]
}

export function parseBulkAction(input: unknown): BulkAction {
  const raw = input as { type?: unknown; status?: unknown; note?: unknown; owner?: unknown; dueDate?: unknown; reason?: unknown } | null
  if (!raw || typeof raw !== 'object') throw new ProjectError(400, 'action is required.')
  if (raw.type === 'status') {
    if (!isFindingStatus(raw.status) || raw.status === 'verified_resolved')
      throw new ProjectError(400, 'status must be open, in_progress or accepted_risk.')
    if (raw.note !== undefined && (typeof raw.note !== 'string' || raw.note.length > 500))
      throw new ProjectError(400, 'note must be text of at most 500 characters.')
    return { type: 'status', status: raw.status, note: raw.note as string | undefined }
  }
  if (raw.type === 'owner') {
    try {
      const owner = parseOwner(raw.owner)
      return {
        type: 'owner',
        owner,
        ...(Object.hasOwn(raw, 'dueDate') ? { dueDate: parseDueDate(raw.dueDate) } : {}),
        reason: typeof raw.reason === 'string' ? raw.reason.slice(0, 300) : undefined,
      }
    } catch (error) {
      throw new ProjectError(400, error instanceof Error ? error.message : 'The owner is not valid.')
    }
  }
  throw new ProjectError(400, 'action.type must be status or owner.')
}

function parseTargets(input: unknown): BulkTarget[] {
  if (!Array.isArray(input) || input.length === 0) throw new ProjectError(400, 'Select at least one finding.')
  if (input.length > MAX_BULK) throw new ProjectError(400, `At most ${MAX_BULK} findings can be changed at once; narrow the selection.`)
  const seen = new Set<string>()
  return input.flatMap((item, index) => {
    const raw = item as Partial<BulkTarget> | null
    if (!raw || typeof raw.workflowId !== 'string' || !/^fo1_[0-9a-f]{24}$/.test(raw.workflowId))
      throw new ProjectError(400, `targets[${index}].workflowId is not valid.`)
    if (seen.has(raw.workflowId)) return []
    seen.add(raw.workflowId)
    return [
      {
        workflowId: raw.workflowId,
        expectStatus: typeof raw.expectStatus === 'string' ? raw.expectStatus : undefined,
        expectLastRevision: Number.isInteger(raw.expectLastRevision) ? raw.expectLastRevision : undefined,
      },
    ]
  })
}

interface Current {
  collection_id: string
  status: string
  last_revision: number
  latest_id: string | null
}

/**
 * Applies one action to many findings, or only previews it. Every item is rechecked on its own: it must still be in this
 * project, still have the status and revision the person saw, and the change must be allowed. One item failing never
 * undoes another, and the outcome lists every failure with a reason and a retry list. The caller has already checked
 * the role for the whole project.
 */
export function bulkTriage(
  projectId: string,
  body: { action?: unknown; targets?: unknown; query?: unknown; dryRun?: unknown },
  who: { subject: string; groups: readonly string[] },
  members: readonly MemberRef[],
  by: string
): BulkOutcome {
  const action = parseBulkAction(body.action)
  const dryRun = body.dryRun === true
  let targets: BulkTarget[]
  let mode: 'selection' | 'query' = 'selection'
  if (body.query !== undefined) {
    mode = 'query'
    let query: InboxQuery
    try {
      query = parseInboxQuery(body.query)
    } catch (error) {
      throw new ProjectError(400, error instanceof Error ? error.message : 'The query is not valid.')
    }
    const found = runInbox(projectId, query, who, members, { limit: MAX_BULK })
    if (found.total > MAX_BULK)
      throw new ProjectError(400, `The query matches ${found.total} findings; at most ${MAX_BULK} can be changed at once. Narrow it first.`)
    if (found.total === 0) throw new ProjectError(400, 'The query matches nothing.')
    targets = found.items.map((item) => ({ workflowId: item.workflowId, expectStatus: item.status, expectLastRevision: item.lastRevision }))
  } else targets = parseTargets(body.targets)

  if (action.type === 'owner' && action.owner && !isMember(action.owner, members))
    throw new ProjectError(400, 'The owner must be a member of this project.')

  const results: BulkResult[] = []
  for (const target of targets) {
    const current = metadataDatabase().transaction((tx) =>
      tx.get<Current>(
        `SELECT o.collection_id, o.status, o.last_revision,
                (SELECT id FROM revisions r WHERE r.collection_id = o.collection_id AND r.project_id = o.project_id ORDER BY seq DESC LIMIT 1) AS latest_id
         FROM finding_occurrences o WHERE o.workflow_id = ? AND o.project_id = ?`,
        target.workflowId,
        projectId
      )
    )
    const fail = (reason: string) => results.push({ workflowId: target.workflowId, ok: false, reason })
    if (!current || !current.latest_id) {
      fail('not found in this project any more')
      continue
    }
    if (target.expectStatus !== undefined && target.expectStatus !== current.status) {
      fail(`changed since you selected it (now ${current.status})`)
      continue
    }
    if (target.expectLastRevision !== undefined && target.expectLastRevision !== current.last_revision) {
      fail('a newer scan changed it since you selected it')
      continue
    }
    try {
      if (action.type === 'status') {
        const from = current.status as FindingStatus
        if (from !== action.status && !canTransition(from, action.status)) {
          fail(`cannot move from ${from} to ${action.status}`)
          continue
        }
        if (!dryRun) setOccurrenceStatus(projectId, current.latest_id, target.workflowId, action.status, by, action.note, current.status)
      } else if (!dryRun) {
        assignOccurrence(
          projectId,
          current.latest_id,
          target.workflowId,
          { owner: action.owner, dueDate: action.dueDate, reason: action.reason },
          by
        )
      }
      results.push({ workflowId: target.workflowId, ok: true })
    } catch (error) {
      fail(error instanceof Error ? error.message : 'failed')
    }
  }
  const failed = results.filter((result) => !result.ok)
  const byId = new Map(targets.map((target) => [target.workflowId, target]))
  return {
    dryRun,
    scope: { mode, count: targets.length },
    results,
    applied: dryRun ? 0 : results.length - failed.length,
    failed: failed.length,
    retry: failed.map((result) => byId.get(result.workflowId) as BulkTarget).map(({ workflowId }) => ({ workflowId })),
  }
}
