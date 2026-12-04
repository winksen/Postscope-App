import { parseProjectConfig, type ProjectConfig } from '../src/lib/projectConfig'
import { policyDigest } from '../src/lib/provenance'
import { DEFAULT_SCORE_WEIGHTS } from '../src/lib/severity'
import { ConflictError, ProjectError, metadataDatabase } from './projectStore'

/**
 * The published policy of a project: the `.postscope.json` format, validated by the same parser the CLI uses, stored with
 * a version number that doubles as the revision token for concurrent edits, and kept in a history so every earlier
 * version can be inspected. Rules, severities, packs, weights, privacy and suppressions all travel in the document.
 */
export interface PublishedPolicy {
  version: number
  policy: ProjectConfig
  digest: string
  updatedAt: number
  updatedBy: string
}

interface Row {
  version: number
  document: string
  digest: string
  updated_at: number
  updated_by: string
}

const MAX_DOCUMENT_BYTES = 200_000

const toPublished = (row: Row): PublishedPolicy => ({
  version: row.version,
  policy: JSON.parse(row.document) as ProjectConfig,
  digest: row.digest,
  updatedAt: row.updated_at,
  updatedBy: row.updated_by,
})

export function getProjectPolicy(projectId: string): PublishedPolicy | null {
  const row = metadataDatabase().transaction((tx) => tx.get<Row>('SELECT * FROM project_policy WHERE project_id = ?', projectId))
  return row ? toPublished(row) : null
}

export function projectPolicyHistory(
  projectId: string
): Array<Omit<PublishedPolicy, 'policy'> & { reviewedBy?: string; draftId?: string; reviewSummary?: unknown }> {
  return metadataDatabase()
    .transaction((tx) =>
      tx.all<Row & { reviewed_by: string | null; draft_id: string | null; review_summary: string | null }>(
        'SELECT * FROM policy_history WHERE project_id = ? ORDER BY version DESC LIMIT 100',
        projectId
      )
    )
    .map(({ version, digest, updated_at, updated_by, reviewed_by, draft_id, review_summary }) => ({
      version,
      digest,
      updatedAt: updated_at,
      updatedBy: updated_by,
      ...(reviewed_by ? { reviewedBy: reviewed_by } : {}),
      ...(draft_id ? { draftId: draft_id } : {}),
      ...(review_summary ? { reviewSummary: JSON.parse(review_summary) as unknown } : {}),
    }))
}

/** The exact document of an earlier version, for rollback. */
export function policyVersionDocument(projectId: string, version: number): unknown | null {
  const row = metadataDatabase().transaction((tx) =>
    tx.get<{ document: string }>('SELECT document FROM policy_history WHERE project_id = ? AND version = ?', projectId, version)
  )
  return row ? (JSON.parse(row.document) as unknown) : null
}

/** What a client sends is checked before anything is stored: an unknown key or rule, or a bad value, is refused with every reason. */
export class PolicyInvalidError extends ProjectError {
  constructor(readonly errors: string[]) {
    super(400, 'The policy is not valid.')
    this.name = 'PolicyInvalidError'
  }
}

/**
 * Publishes a new version. `expectedVersion` is the version the author started from (0 when nothing was published): a
 * different current version is a conflict and nothing is written.
 */
export interface PublishMeta {
  /** Who reviewed it, the draft it came from, and the reviewed change summary (affected rules, sample delta). */
  reviewedBy?: string
  draftId?: string
  reviewSummary?: unknown
}

export function setProjectPolicy(
  projectId: string,
  input: unknown,
  updatedBy: string,
  expectedVersion?: number,
  meta: PublishMeta = {}
): PublishedPolicy {
  if (JSON.stringify(input ?? null).length > MAX_DOCUMENT_BYTES) throw new PolicyInvalidError(['the policy is larger than 200 KB'])
  const { config, errors } = parseProjectConfig(input)
  if (errors.length) throw new PolicyInvalidError(errors)
  const document = JSON.stringify(config)
  const digest = policyDigest(
    {
      disabledRules: config.disabledRules,
      severityOverrides: config.severityOverrides,
      rulePacks: config.rulePacks,
      suppressions: config.suppressions,
      allowlists: config.allowlists,
      identityContext: config.identityContext,
    },
    { ...DEFAULT_SCORE_WEIGHTS, ...config.weights }
  )
  return metadataDatabase().transaction((tx) => {
    if (!tx.get('SELECT 1 AS present FROM projects WHERE id = ?', projectId)) throw new ProjectError(404, 'Project not found')
    const current = tx.get<{ version: number }>('SELECT version FROM project_policy WHERE project_id = ?', projectId)?.version ?? 0
    if (expectedVersion !== undefined && expectedVersion !== current) throw new ConflictError(String(current))
    const version = current + 1
    const now = Date.now()
    tx.run(
      'INSERT INTO project_policy (project_id, version, document, digest, updated_at, updated_by) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(project_id) DO UPDATE SET version = excluded.version, document = excluded.document, digest = excluded.digest, updated_at = excluded.updated_at, updated_by = excluded.updated_by',
      projectId,
      version,
      document,
      digest,
      now,
      updatedBy
    )
    tx.run(
      'INSERT INTO policy_history (project_id, version, document, digest, updated_at, updated_by, reviewed_by, draft_id, review_summary) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      projectId,
      version,
      document,
      digest,
      now,
      updatedBy,
      meta.reviewedBy ?? null,
      meta.draftId ?? null,
      meta.reviewSummary === undefined ? null : JSON.stringify(meta.reviewSummary)
    )
    return { version, policy: config, digest, updatedAt: now, updatedBy }
  })
}
