import { randomUUID } from 'node:crypto'
import { parseCollection } from '../src/lib/parser'
import { findingImpact, summarizePolicyChange, type FindingImpact } from '../src/lib/policyDiff'
import { parseProjectConfig, type ProjectConfig } from '../src/lib/projectConfig'
import { policyDigest } from '../src/lib/provenance'
import { DEFAULT_SCORE_WEIGHTS } from '../src/lib/severity'
import { separationRequired } from './exceptionStore'
import { getCollection, listCollectionsPage, withLibraryScope } from './libraryStore'
import { PolicyInvalidError, getProjectPolicy, policyVersionDocument, setProjectPolicy, type PublishedPolicy } from './projectPolicy'
import { ConflictError, ProjectError, metadataDatabase } from './projectStore'

export interface DraftSummary {
  changes: string[]
  /** Rules whose switch or severity changes. */
  affectedRules: string[]
  sample: { collections: number; appear: FindingImpact['appear']; disappear: FindingImpact['disappear']; changed: FindingImpact['changed'] }
}

export interface PolicyDraft {
  id: string
  state: 'draft' | 'approved' | 'rejected' | 'withdrawn' | 'superseded'
  baseVersion: number
  digest: string
  summary: DraftSummary
  author: string
  createdAt: number
  decidedBy?: string
  decidedAt?: number
  note?: string
}

interface Row {
  id: string
  state: string
  base_version: number
  document: string
  digest: string
  summary: string
  author: string
  created_at: number
  decided_by: string | null
  decided_at: number | null
  note: string | null
}

const toDraft = (row: Row): PolicyDraft => ({
  id: row.id,
  state: row.state as PolicyDraft['state'],
  baseVersion: row.base_version,
  digest: row.digest,
  summary: JSON.parse(row.summary) as DraftSummary,
  author: row.author,
  createdAt: row.created_at,
  ...(row.decided_by ? { decidedBy: row.decided_by } : {}),
  ...(row.decided_at !== null ? { decidedAt: row.decided_at } : {}),
  ...(row.note ? { note: row.note } : {}),
})

const auditOf = (config: ProjectConfig | null) => ({
  disabledRules: config?.disabledRules,
  severityOverrides: config?.severityOverrides,
  rulePacks: config?.rulePacks,
  suppressions: config?.suppressions,
  allowlists: config?.allowlists,
  identityContext: config?.identityContext,
})

/** Runs both policies over the project's most recent saved collections, with the same engine as every scan. */
async function sampleDelta(projectId: string, before: ProjectConfig | null, after: ProjectConfig): Promise<DraftSummary['sample']> {
  const sample: DraftSummary['sample'] = { collections: 0, appear: [], disappear: [], changed: [] }
  await withLibraryScope(projectId, async () => {
    const page = await listCollectionsPage({ limit: 3 })
    for (const item of page.items) {
      const stored = await getCollection(item.id)
      if (!stored) continue
      try {
        const impact = findingImpact(parseCollection(JSON.parse(stored.rawJson) as unknown), auditOf(before), auditOf(after))
        sample.collections += 1
        for (const key of ['appear', 'disappear', 'changed'] as const)
          for (const entry of impact[key]) (sample[key] as unknown[]).push({ ...entry, collection: stored.name })
      } catch {
        /* a collection that cannot be parsed is left out of the sample */
      }
    }
  })
  return sample
}

/** A draft never changes the active policy; the summary is computed here from the active policy and the sample, not taken from the client. */
export async function createDraft(projectId: string, input: unknown, author: string, now: number = Date.now()): Promise<PolicyDraft> {
  if (JSON.stringify(input ?? null).length > 200_000) throw new PolicyInvalidError(['the policy is larger than 200 KB'])
  const { config, errors } = parseProjectConfig(input)
  if (errors.length) throw new PolicyInvalidError(errors)
  const active = getProjectPolicy(projectId)
  const changes = summarizePolicyChange(active?.policy ?? null, config)
  const sample = await sampleDelta(projectId, active?.policy ?? null, config)
  const affectedRules = [...new Set(changes.flatMap((line) => line.match(/\b[A-Z][A-Z0-9_]{3,}\b/g) ?? []))].sort()
  const summary: DraftSummary = { changes, affectedRules, sample }
  return metadataDatabase().transaction((tx) => {
    if (!tx.get('SELECT 1 AS present FROM projects WHERE id = ?', projectId)) throw new ProjectError(404, 'Project not found')
    tx.run("UPDATE policy_drafts SET state = 'superseded' WHERE project_id = ? AND state = 'draft' AND author = ?", projectId, author)
    const id = randomUUID()
    tx.run(
      'INSERT INTO policy_drafts (id, project_id, state, base_version, document, digest, summary, author, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      id,
      projectId,
      'draft',
      active?.version ?? 0,
      JSON.stringify(config),
      draftDigest(config),
      JSON.stringify(summary),
      author,
      now
    )
    return toDraft(tx.get<Row>('SELECT * FROM policy_drafts WHERE id = ?', id) as Row)
  })
}

function draftDigest(config: ProjectConfig): string {
  // The digest of the policy this draft would activate, identical to the one the published version will carry.
  return policyDigestFor(config)
}

function policyDigestFor(config: ProjectConfig): string {
  return policyDigest(auditOf(config), { ...DEFAULT_SCORE_WEIGHTS, ...config.weights })
}

export function listDrafts(projectId: string): PolicyDraft[] {
  return metadataDatabase().transaction((tx) =>
    tx.all<Row>('SELECT * FROM policy_drafts WHERE project_id = ? ORDER BY created_at DESC, id LIMIT 100', projectId).map(toDraft)
  )
}

/**
 * Activates or refuses a draft. The reviewer must hold the reviewer or administrator role (checked by the caller), cannot be
 * the author when separation is required, and a draft made against an older active policy cannot be activated. Activation
 * records the reviewer and the reviewed summary in the policy history.
 */
export function decideDraft(
  projectId: string,
  id: string,
  decision: unknown,
  by: string,
  noteInput: unknown,
  options: { now?: number; separation?: boolean } = {}
): { draft: PolicyDraft; published?: PublishedPolicy } {
  if (decision !== 'approve' && decision !== 'reject' && decision !== 'withdraw')
    throw new ProjectError(400, 'decision must be approve, reject or withdraw.')
  const note = typeof noteInput === 'string' && noteInput.trim() ? noteInput.trim().slice(0, 500) : undefined
  if (decision === 'reject' && !note) throw new ProjectError(400, 'A refusal needs a reason.')
  const now = options.now ?? Date.now()
  const row = metadataDatabase().transaction((tx) =>
    tx.get<Row>('SELECT * FROM policy_drafts WHERE id = ? AND project_id = ?', id, projectId)
  )
  if (!row) throw new ProjectError(404, 'Draft not found')
  if (row.state !== 'draft') throw new ProjectError(400, `This draft is already ${row.state}.`)
  if (decision === 'withdraw' && row.author !== by) throw new ProjectError(403, 'Only the author can withdraw a draft.')
  let published: PublishedPolicy | undefined
  if (decision === 'approve') {
    if ((options.separation ?? separationRequired()) && row.author === by)
      throw new ProjectError(403, 'You cannot approve your own draft; another reviewer must.')
    try {
      published = setProjectPolicy(projectId, JSON.parse(row.document) as unknown, by, row.base_version, {
        reviewedBy: by,
        draftId: id,
        reviewSummary: JSON.parse(row.summary) as unknown,
      })
    } catch (error) {
      if (error instanceof ConflictError)
        throw new ProjectError(409, 'The active policy changed after this draft was made; create the draft again.')
      throw error
    }
  }
  const state = decision === 'approve' ? 'approved' : decision === 'reject' ? 'rejected' : 'withdrawn'
  const updated = metadataDatabase().transaction((tx) => {
    tx.run('UPDATE policy_drafts SET state = ?, decided_by = ?, decided_at = ?, note = ? WHERE id = ?', state, by, now, note ?? null, id)
    return toDraft(tx.get<Row>('SELECT * FROM policy_drafts WHERE id = ?', id) as Row)
  })
  return { draft: updated, published }
}

/** Publishes an earlier version again as a new version, so history stays linear and the old document is reproduced exactly. */
export function rollbackPolicy(projectId: string, toVersion: number, by: string, expectedVersion?: number): PublishedPolicy {
  const document = policyVersionDocument(projectId, toVersion)
  if (!document) throw new ProjectError(404, `Policy version ${toVersion} does not exist.`)
  return setProjectPolicy(projectId, document, by, expectedVersion, { reviewedBy: by, reviewSummary: { rollbackTo: toVersion } })
}
