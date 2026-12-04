import { randomUUID } from 'node:crypto'
import { parseBaseline, type Baseline } from '../src/lib/baseline'
import { baselineReviewLines, compareBaselines, type BaselineChange } from '../src/lib/baselineReview'
import { canonicalJson } from '../src/lib/canonicalJson'
import { sha256Hex } from '../src/lib/sha256'
import { separationRequired } from './exceptionStore'
import { ProjectError, metadataDatabase } from './projectStore'

export interface ApprovedBaseline {
  version: number
  digest: string
  entries: number
  approvedBy: string
  approvedAt: number
}

export interface BaselineProposal {
  id: string
  state: 'proposed' | 'approved' | 'rejected' | 'withdrawn' | 'superseded'
  baseVersion: number
  digest: string
  blanket: boolean
  review: string[]
  counts: { added: number; removed: number; reappearing: number; unchanged: number }
  proposedBy: string
  proposedAt: number
  decidedBy?: string
  decidedAt?: number
  note?: string
}

interface ProposalRow {
  id: string
  state: string
  base_version: number
  digest: string
  summary: string
  blanket: number
  proposed_by: string
  proposed_at: number
  decided_by: string | null
  decided_at: number | null
  note: string | null
}

const MAX_ENTRIES = 20_000

const toProposal = (row: ProposalRow): BaselineProposal => {
  const stored = JSON.parse(row.summary) as { review: string[]; counts: BaselineProposal['counts'] }
  return {
    id: row.id,
    state: row.state as BaselineProposal['state'],
    baseVersion: row.base_version,
    digest: row.digest,
    blanket: row.blanket === 1,
    review: stored.review,
    counts: stored.counts,
    proposedBy: row.proposed_by,
    proposedAt: row.proposed_at,
    ...(row.decided_by ? { decidedBy: row.decided_by } : {}),
    ...(row.decided_at !== null ? { decidedAt: row.decided_at } : {}),
    ...(row.note ? { note: row.note } : {}),
  }
}

const digestOf = (baseline: Baseline) => sha256Hex(canonicalJson(baseline.entries.map((entry) => entry.fingerprint).sort())).slice(0, 16)

export function approvedBaseline(projectId: string): { current: ApprovedBaseline | null; entries: Baseline['entries'] } {
  const row = metadataDatabase().transaction((tx) =>
    tx.get<{ version: number; document: string; digest: string; approved_by: string; approved_at: number }>(
      'SELECT * FROM project_baselines WHERE project_id = ?',
      projectId
    )
  )
  if (!row) return { current: null, entries: [] }
  const baseline = parseBaseline(JSON.parse(row.document))
  return {
    current: {
      version: row.version,
      digest: row.digest,
      entries: baseline.entries.length,
      approvedBy: row.approved_by,
      approvedAt: row.approved_at,
    },
    entries: baseline.entries,
  }
}

export function listProposals(projectId: string): BaselineProposal[] {
  return metadataDatabase().transaction((tx) =>
    tx
      .all<ProposalRow>('SELECT * FROM baseline_proposals WHERE project_id = ? ORDER BY proposed_at DESC, id LIMIT 100', projectId)
      .map(toProposal)
  )
}

/**
 * Proposes a new project baseline. The summary against the approved baseline is computed here, not taken from the client,
 * and a blanket update is marked as such. A proposal changes nothing until a reviewer approves it.
 */
export function proposeBaseline(projectId: string, input: unknown, by: string, now: number = Date.now()): BaselineProposal {
  let baseline: Baseline
  try {
    baseline = parseBaseline(input)
  } catch (error) {
    throw new ProjectError(400, error instanceof Error ? error.message : 'The baseline is not valid.')
  }
  if (baseline.entries.length > MAX_ENTRIES) throw new ProjectError(400, `A baseline can hold at most ${MAX_ENTRIES} occurrences.`)
  return metadataDatabase().transaction((tx) => {
    const current = tx.get<{ version: number; document: string }>(
      'SELECT version, document FROM project_baselines WHERE project_id = ?',
      projectId
    )
    const before = current ? parseBaseline(JSON.parse(current.document)).entries : []
    const removedBefore = new Set(
      tx.all<{ fingerprint: string }>('SELECT fingerprint FROM baseline_removed WHERE project_id = ?', projectId).map((r) => r.fingerprint)
    )
    const change: BaselineChange = compareBaselines(before, baseline.entries, removedBefore)
    if (change.added.length === 0 && change.removed.length === 0) throw new ProjectError(400, 'The proposal does not change the baseline.')
    const summary = {
      review: baselineReviewLines(change),
      counts: {
        added: change.added.length,
        removed: change.removed.length,
        reappearing: change.reappearing.length,
        unchanged: change.unchanged,
      },
    }
    // A newer proposal replaces an older open one from the same author.
    tx.run(
      "UPDATE baseline_proposals SET state = 'superseded' WHERE project_id = ? AND state = 'proposed' AND proposed_by = ?",
      projectId,
      by
    )
    const id = randomUUID()
    tx.run(
      'INSERT INTO baseline_proposals (id, project_id, state, base_version, document, digest, summary, blanket, proposed_by, proposed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      id,
      projectId,
      'proposed',
      current?.version ?? 0,
      JSON.stringify(baseline),
      digestOf(baseline),
      JSON.stringify(summary),
      change.blanket ? 1 : 0,
      by,
      now
    )
    return toProposal(tx.get<ProposalRow>('SELECT * FROM baseline_proposals WHERE id = ?', id) as ProposalRow)
  })
}

/**
 * Decides on a proposal. The caller has the reviewer or administrator role. The proposer cannot approve their own
 * proposal when separation is required, a proposal made against an older baseline cannot be approved, and a blanket
 * update can only be approved by an administrator.
 */
export function decideProposal(
  projectId: string,
  id: string,
  decision: unknown,
  by: string,
  role: string,
  noteInput: unknown,
  options: { now?: number; separation?: boolean } = {}
): BaselineProposal {
  if (decision !== 'approve' && decision !== 'reject') throw new ProjectError(400, 'decision must be approve or reject.')
  const note = typeof noteInput === 'string' && noteInput.trim() ? noteInput.trim().slice(0, 500) : undefined
  if (decision === 'reject' && !note) throw new ProjectError(400, 'A refusal needs a reason.')
  const now = options.now ?? Date.now()
  return metadataDatabase().transaction((tx) => {
    const row = tx.get<ProposalRow & { document: string }>(
      'SELECT * FROM baseline_proposals WHERE id = ? AND project_id = ?',
      id,
      projectId
    )
    if (!row) throw new ProjectError(404, 'Proposal not found')
    if (row.state !== 'proposed') throw new ProjectError(400, `This proposal is already ${row.state}.`)
    if (decision === 'approve') {
      if ((options.separation ?? separationRequired()) && row.proposed_by === by)
        throw new ProjectError(403, 'You cannot approve your own proposal; another reviewer must.')
      if (row.blanket === 1 && role !== 'admin')
        throw new ProjectError(403, 'This update accepts many findings at once; only an administrator can approve it.')
      const current = tx.get<{ version: number; document: string }>(
        'SELECT version, document FROM project_baselines WHERE project_id = ?',
        projectId
      )
      if ((current?.version ?? 0) !== row.base_version)
        throw new ProjectError(409, 'The approved baseline changed after this proposal was made; propose again.')
      const before = current ? parseBaseline(JSON.parse(current.document)).entries : []
      const after = parseBaseline(JSON.parse(row.document)).entries
      const change = compareBaselines(before, after)
      for (const entry of change.removed)
        tx.run('INSERT OR IGNORE INTO baseline_removed (project_id, fingerprint) VALUES (?, ?)', projectId, entry.fingerprint)
      for (const entry of change.added)
        tx.run('DELETE FROM baseline_removed WHERE project_id = ? AND fingerprint = ?', projectId, entry.fingerprint)
      tx.run(
        'INSERT INTO project_baselines (project_id, version, document, digest, approved_by, approved_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(project_id) DO UPDATE SET version = excluded.version, document = excluded.document, digest = excluded.digest, approved_by = excluded.approved_by, approved_at = excluded.approved_at',
        projectId,
        row.base_version + 1,
        row.document,
        row.digest,
        by,
        now
      )
    }
    tx.run(
      'UPDATE baseline_proposals SET state = ?, decided_by = ?, decided_at = ?, note = ? WHERE id = ?',
      decision === 'approve' ? 'approved' : 'rejected',
      by,
      now,
      note ?? null,
      id
    )
    return toProposal(tx.get<ProposalRow>('SELECT * FROM baseline_proposals WHERE id = ?', id) as ProposalRow)
  })
}
