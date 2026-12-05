import {
  buildIssueDraft,
  MAX_ISSUES_PER_PUBLISH,
  parseMarker,
  previewDigest,
  type IssueDraft,
  type IssueOutcome,
} from '../src/lib/issueHandoff'
import { redactSecretsInText } from '../src/lib/secretPatterns'
import { ProjectError, metadataDatabase } from './projectStore'

/**
 * Publishing findings to an issue tracker, for any tracker that can implement `IssueClient`. It is always an explicit act:
 * a person previews exactly what would be created or updated, and publishing is refused when that differs from what they
 * saw. Local state is never touched by the outcome: a finding stays as it is whether the issue is created, updated, closed
 * on the tracker, deleted, or refused.
 */
export class IssueClientError extends Error {
  constructor(
    readonly kind: 'denied' | 'not-found' | 'rate-limit' | 'unavailable' | 'invalid',
    message: string,
    readonly retryAfterSeconds?: number
  ) {
    super(message)
    this.name = 'IssueClientError'
  }
}

export interface RemoteIssue {
  /** The number the tracker uses to address the issue (a GitHub number, a GitLab iid). */
  number: number
  state: 'open' | 'closed'
  body: string | null
}

export interface IssueClient {
  /** Every issue (open and closed) that carries the PostScope label, up to a bounded number of pages. */
  listLabeled(repo: string): Promise<RemoteIssue[]>
  create(repo: string, issue: { title: string; body: string; labels: string[] }): Promise<RemoteIssue>
  update(repo: string, number: number, issue: { title: string; body: string }): Promise<RemoteIssue>
}

/** What differs between trackers: how a repository is named, allowed and authenticated, and the client. */
export interface IssueProvider {
  /** Stored with each link, so one project can use more than one tracker. */
  name: 'github' | 'gitlab'
  /** Validates a repository (or project path) and returns it as stored, or throws a `ProjectError`. Covers the operator allowlist and that a credential exists. */
  checkRepository(projectId: string, repo: unknown): string
  /** The client for one project and repository. */
  client(projectId: string, repo: string): IssueClient
}

interface OccurrenceRow {
  workflow_id: string
  rule_id: string
}
interface LinkRow {
  workflow_id: string
  issue_number: number
  remote_state: string
  body_digest: string
}

export interface IssuePreview {
  provider: string
  repo: string
  digest: string
  items: Array<{
    workflowId: string
    ruleId: string
    title: string
    body: string
    plan: 'create' | 'update' | 'unchanged' | 'closed-remotely'
    issueNumber?: number
  }>
  problems: string[]
}

function draftsFor(projectId: string, workflowIds: unknown): { drafts: IssueDraft[]; problems: string[] } {
  if (!Array.isArray(workflowIds) || workflowIds.length === 0 || workflowIds.some((id) => typeof id !== 'string'))
    throw new ProjectError(400, 'Select at least one finding.')
  const ids = [...new Set(workflowIds as string[])]
  if (ids.length > MAX_ISSUES_PER_PUBLISH) throw new ProjectError(400, `Publish at most ${MAX_ISSUES_PER_PUBLISH} findings at a time.`)
  const rows = metadataDatabase().transaction((tx) =>
    tx.all<OccurrenceRow>(
      `SELECT workflow_id, rule_id FROM finding_occurrences WHERE project_id = ? AND workflow_id IN (${ids.map(() => '?').join(',')})`,
      projectId,
      ...ids
    )
  )
  const problems: string[] = []
  const drafts: IssueDraft[] = []
  for (const id of ids) {
    const row = rows.find((candidate) => candidate.workflow_id === id)
    if (!row) {
      problems.push(`The finding ${id.slice(0, 30)} was not found in this project.`)
      continue
    }
    const built = buildIssueDraft({ projectId, workflowId: id, ruleId: row.rule_id })
    if (built.ok) drafts.push(built.draft)
    else problems.push(built.problem)
  }
  drafts.sort((a, b) => a.workflowId.localeCompare(b.workflowId))
  return { drafts, problems }
}

const linksOf = (projectId: string, provider: string, repo: string): Map<string, LinkRow> =>
  new Map(
    metadataDatabase()
      .transaction((tx) =>
        tx.all<LinkRow>(
          'SELECT workflow_id, issue_number, remote_state, body_digest FROM issue_links WHERE project_id = ? AND provider = ? AND repo = ?',
          projectId,
          provider,
          repo
        )
      )
      .map((row) => [row.workflow_id, row])
  )

/** What publishing would do now. Nothing is sent and nothing is stored. */
export function previewIssues(provider: IssueProvider, projectId: string, repoInput: unknown, workflowIds: unknown): IssuePreview {
  const repo = provider.checkRepository(projectId, repoInput)
  const { drafts, problems } = draftsFor(projectId, workflowIds)
  const links = linksOf(projectId, provider.name, repo)
  return {
    provider: provider.name,
    repo,
    digest: previewDigest(`${provider.name}:${repo}`, drafts),
    items: drafts.map((draft) => {
      const link = links.get(draft.workflowId)
      const plan = !link
        ? 'create'
        : link.remote_state === 'closed'
          ? 'closed-remotely'
          : link.body_digest === draft.bodyDigest
            ? 'unchanged'
            : 'update'
      return {
        workflowId: draft.workflowId,
        ruleId: draft.ruleId,
        title: draft.title,
        body: draft.body,
        plan,
        ...(link ? { issueNumber: link.issue_number } : {}),
      }
    }),
    problems,
  }
}

export interface PublishResult {
  outcomes: IssueOutcome[]
  /** Set when the run stopped early: a credential problem, a rate limit or an outage. Local findings are untouched. */
  stopped?: { kind: 'denied' | 'not-found' | 'rate-limit' | 'unavailable' | 'invalid'; reason: string; retryAfterSeconds?: number }
}

const save = (
  projectId: string,
  provider: string,
  repo: string,
  draft: IssueDraft,
  number: number,
  state: string,
  by: string,
  now: number
) =>
  metadataDatabase().transaction((tx) =>
    tx.run(
      `INSERT INTO issue_links (project_id, provider, repo, workflow_id, issue_number, remote_state, body_digest, created_by, created_at, synced_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(project_id, provider, repo, workflow_id) DO UPDATE SET issue_number = excluded.issue_number, remote_state = excluded.remote_state,
         body_digest = excluded.body_digest, synced_at = excluded.synced_at`,
      projectId,
      provider,
      repo,
      draft.workflowId,
      number,
      state,
      draft.bodyDigest,
      by,
      now,
      now
    )
  )

/**
 * Publishes what the preview showed. The preview digest must match what would be sent now. Each selected finding ends as
 * created, updated, unchanged, adopted (an issue made earlier whose link was lost, found by its marker), closed on the
 * tracker (left alone) or failed. A credential problem, a rate limit or an outage stops the run and says so. Nothing here
 * changes a finding, its status or its owner.
 */
export async function publishIssues(
  provider: IssueProvider,
  projectId: string,
  input: { repo: unknown; workflowIds: unknown; previewDigest: unknown },
  by: string,
  options: { client?: IssueClient; now?: () => number } = {}
): Promise<PublishResult> {
  const repo = provider.checkRepository(projectId, input.repo)
  const { drafts, problems } = draftsFor(projectId, input.workflowIds)
  if (problems.length > 0) throw new ProjectError(400, problems[0])
  if (typeof input.previewDigest !== 'string' || input.previewDigest !== previewDigest(`${provider.name}:${repo}`, drafts))
    throw new ProjectError(409, 'What would be published changed since the preview. Preview again before publishing.')
  const client = options.client ?? provider.client(projectId, repo)
  const now = options.now ?? Date.now
  const outcomes: IssueOutcome[] = []
  const stop = (error: unknown): PublishResult => {
    const known = error instanceof IssueClientError ? error : new IssueClientError('unavailable', 'The tracker could not be reached.')
    return {
      outcomes,
      stopped: {
        kind: known.kind,
        reason: redactSecretsInText(known.message),
        ...(known.retryAfterSeconds ? { retryAfterSeconds: known.retryAfterSeconds } : {}),
      },
    }
  }

  let remote: RemoteIssue[]
  try {
    remote = await client.listLabeled(repo)
  } catch (error) {
    return stop(error)
  }
  const byNumber = new Map(remote.map((issue) => [issue.number, issue]))
  const byMarker = new Map<string, RemoteIssue>()
  for (const issue of remote) {
    const marker = parseMarker(issue.body)
    if (marker && marker.projectId === projectId && !byMarker.has(marker.workflowId)) byMarker.set(marker.workflowId, issue)
  }
  const links = linksOf(projectId, provider.name, repo)
  const keep = (draft: IssueDraft, number: number, state: string) => save(projectId, provider.name, repo, draft, number, state, by, now())

  for (const draft of drafts) {
    try {
      const link = links.get(draft.workflowId)
      let number = link?.issue_number
      let state = link ? (byNumber.get(link.issue_number)?.state ?? (link.remote_state as 'open' | 'closed')) : undefined
      let adopted = false
      if (!link) {
        const found = byMarker.get(draft.workflowId)
        if (found) {
          number = found.number
          state = found.state
          adopted = true
        }
      }
      if (number === undefined) {
        const created = await client.create(repo, { title: draft.title, body: draft.body, labels: draft.labels })
        keep(draft, created.number, created.state)
        outcomes.push({ workflowId: draft.workflowId, action: 'created', issueNumber: created.number })
        continue
      }
      if (state === 'closed') {
        keep({ ...draft, bodyDigest: link?.body_digest ?? 'unsynced' }, number, 'closed')
        outcomes.push({
          workflowId: draft.workflowId,
          action: 'closed-remotely',
          issueNumber: number,
          reason: 'The issue is closed on the tracker. It was left closed and the finding here is unchanged.',
        })
        continue
      }
      if (!adopted && link && link.body_digest === draft.bodyDigest && byNumber.has(number)) {
        outcomes.push({ workflowId: draft.workflowId, action: 'unchanged', issueNumber: number })
        continue
      }
      await client.update(repo, number, { title: draft.title, body: draft.body })
      keep(draft, number, 'open')
      outcomes.push({ workflowId: draft.workflowId, action: adopted ? 'adopted' : 'updated', issueNumber: number })
    } catch (error) {
      if (error instanceof IssueClientError && error.kind === 'not-found' && links.has(draft.workflowId)) {
        outcomes.push({
          workflowId: draft.workflowId,
          action: 'failed',
          issueNumber: links.get(draft.workflowId)?.issue_number,
          reason: 'The issue no longer exists on the tracker. The link was kept; the finding here is unchanged.',
        })
        continue
      }
      return stop(error)
    }
  }
  return { outcomes }
}

export function listIssueLinks(projectId: string) {
  return metadataDatabase()
    .transaction((tx) =>
      tx.all<{ provider: string; repo: string; workflow_id: string; issue_number: number; remote_state: string; synced_at: number }>(
        'SELECT provider, repo, workflow_id, issue_number, remote_state, synced_at FROM issue_links WHERE project_id = ? ORDER BY synced_at DESC LIMIT 500',
        projectId
      )
    )
    .map((row) => ({
      provider: row.provider,
      repo: row.repo,
      workflowId: row.workflow_id,
      issueNumber: row.issue_number,
      remoteState: row.remote_state,
      syncedAt: row.synced_at,
    }))
}
