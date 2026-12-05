import {
  buildIssueDraft,
  ISSUE_LABEL,
  MAX_ISSUES_PER_PUBLISH,
  parseMarker,
  previewDigest,
  REPOSITORY,
  type IssueDraft,
  type IssueOutcome,
} from '../src/lib/issueHandoff'
import { redactSecretsInText } from '../src/lib/secretPatterns'
import { getIssueConfig } from './runtimeConfig'
import { ProjectError, metadataDatabase } from './projectStore'

/**
 * Publishing findings to GitHub as issues. It is always an explicit act: a person previews exactly what would be created
 * or updated, and publishing is refused when that differs from what they saw. Local state is never touched by the outcome.
 * A finding stays as it is whether the issue is created, updated, closed on GitHub, deleted, or refused.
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
  number: number
  state: 'open' | 'closed'
  body: string | null
}

export interface IssueClient {
  /** Every issue (open and closed) that carries the PostScope label, newest first, up to a bounded number of pages. */
  listLabeled(repo: string): Promise<RemoteIssue[]>
  create(repo: string, issue: { title: string; body: string; labels: string[] }): Promise<RemoteIssue>
  update(repo: string, number: number, issue: { title: string; body: string }): Promise<RemoteIssue>
}

export const GITHUB_API = 'https://api.github.com'
const PAGE_LIMIT = 5
const TIMEOUT_MS = 15_000
const MAX_RESPONSE_BYTES = 2_000_000

export function githubClient(token: string, fetchImpl: typeof fetch = fetch): IssueClient {
  async function call(method: string, path: string, body?: unknown): Promise<unknown> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
    try {
      const response = await fetchImpl(`${GITHUB_API}${path}`, {
        method,
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'PostScope-Issues/1',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
      const retryAfter = Number(response.headers.get('retry-after') ?? '')
      const exhausted = response.headers.get('x-ratelimit-remaining') === '0'
      if (response.status >= 300 && response.status < 400)
        throw new IssueClientError('invalid', 'GitHub answered with a redirect, which is not followed.')
      if (response.status === 429 || (response.status === 403 && (exhausted || (Number.isFinite(retryAfter) && retryAfter > 0))))
        throw new IssueClientError(
          'rate-limit',
          'GitHub is rate limiting this credential.',
          Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : undefined
        )
      if (response.status === 401 || response.status === 403)
        throw new IssueClientError('denied', 'GitHub refused the credential or it lacks the Issues permission for this repository.')
      if (response.status === 404 || response.status === 410)
        throw new IssueClientError('not-found', 'The repository or issue was not found, or the credential cannot see it.')
      if (response.status === 422) throw new IssueClientError('invalid', 'GitHub rejected the issue.')
      if (response.status >= 500) throw new IssueClientError('unavailable', `GitHub failed (${response.status}).`)
      if (!response.ok) throw new IssueClientError('invalid', `GitHub answered ${response.status}.`)
      const text = await response.text()
      if (text.length > MAX_RESPONSE_BYTES) throw new IssueClientError('invalid', 'The answer from GitHub was too large.')
      return text ? JSON.parse(text) : null
    } catch (error) {
      if (error instanceof IssueClientError) throw error
      throw new IssueClientError(
        'unavailable',
        redactSecretsInText(
          error instanceof Error && error.name === 'AbortError' ? 'GitHub did not answer in time.' : 'GitHub could not be reached.'
        )
      )
    } finally {
      clearTimeout(timer)
    }
  }
  const shape = (raw: unknown): RemoteIssue => {
    const item = raw as { number?: unknown; state?: unknown; body?: unknown }
    if (typeof item?.number !== 'number') throw new IssueClientError('invalid', 'GitHub answered with something that is not an issue.')
    return {
      number: item.number,
      state: item.state === 'closed' ? 'closed' : 'open',
      body: typeof item.body === 'string' ? item.body : null,
    }
  }
  return {
    async listLabeled(repo) {
      const found: RemoteIssue[] = []
      for (let page = 1; page <= PAGE_LIMIT; page += 1) {
        const items = (await call('GET', `/repos/${repo}/issues?labels=${ISSUE_LABEL}&state=all&per_page=100&page=${page}`)) as Array<
          Record<string, unknown>
        >
        if (!Array.isArray(items)) throw new IssueClientError('invalid', 'GitHub answered with something that is not a list.')
        for (const item of items) if (!('pull_request' in item)) found.push(shape(item))
        if (items.length < 100) break
      }
      return found
    },
    async create(repo, issue) {
      return shape(await call('POST', `/repos/${repo}/issues`, issue))
    },
    async update(repo, number, issue) {
      return shape(await call('PATCH', `/repos/${repo}/issues/${number}`, issue))
    },
  }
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

function checkRepository(projectId: string, repo: unknown): string {
  if (typeof repo !== 'string' || !REPOSITORY.test(repo)) throw new ProjectError(400, 'The repository must be written as owner/name.')
  const config = getIssueConfig()
  if (!config.repos.includes(repo)) throw new ProjectError(400, 'This repository is not on the operator allowlist (GITHUB_ISSUE_REPOS).')
  if (!config.tokens.some((entry) => entry.projectId === projectId && entry.repo === repo))
    throw new ProjectError(400, 'No credential is configured for this project and repository (GITHUB_ISSUE_TOKENS).')
  return repo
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

const linksOf = (projectId: string, repo: string): Map<string, LinkRow> =>
  new Map(
    metadataDatabase()
      .transaction((tx) =>
        tx.all<LinkRow>(
          'SELECT workflow_id, issue_number, remote_state, body_digest FROM issue_links WHERE project_id = ? AND provider = ? AND repo = ?',
          projectId,
          'github',
          repo
        )
      )
      .map((row) => [row.workflow_id, row])
  )

/** What publishing would do now. Nothing is sent and nothing is stored. */
export function previewIssues(projectId: string, repoInput: unknown, workflowIds: unknown): IssuePreview {
  const repo = checkRepository(projectId, repoInput)
  const { drafts, problems } = draftsFor(projectId, workflowIds)
  const links = linksOf(projectId, repo)
  return {
    repo,
    digest: previewDigest(repo, drafts),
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

const save = (projectId: string, repo: string, draft: IssueDraft, number: number, state: string, by: string, now: number) =>
  metadataDatabase().transaction((tx) =>
    tx.run(
      `INSERT INTO issue_links (project_id, provider, repo, workflow_id, issue_number, remote_state, body_digest, created_by, created_at, synced_at)
       VALUES (?, 'github', ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(project_id, provider, repo, workflow_id) DO UPDATE SET issue_number = excluded.issue_number, remote_state = excluded.remote_state,
         body_digest = excluded.body_digest, synced_at = excluded.synced_at`,
      projectId,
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
 * created, updated, unchanged, adopted (an issue made earlier whose link was lost, found by its marker), closed on GitHub
 * (left alone) or failed. A credential problem, a rate limit or an outage stops the run and says so. Nothing here changes a
 * finding, its status or its owner.
 */
export async function publishIssues(
  projectId: string,
  input: { repo: unknown; workflowIds: unknown; previewDigest: unknown },
  by: string,
  options: { client?: IssueClient; now?: () => number } = {}
): Promise<PublishResult> {
  const repo = checkRepository(projectId, input.repo)
  const { drafts, problems } = draftsFor(projectId, input.workflowIds)
  if (problems.length > 0) throw new ProjectError(400, problems[0])
  if (typeof input.previewDigest !== 'string' || input.previewDigest !== previewDigest(repo, drafts))
    throw new ProjectError(409, 'What would be published changed since the preview. Preview again before publishing.')
  const token = getIssueConfig().tokens.find((entry) => entry.projectId === projectId && entry.repo === repo)?.token as string
  const client = options.client ?? githubClient(token)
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
  const links = linksOf(projectId, repo)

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
        save(projectId, repo, draft, created.number, created.state, by, now())
        outcomes.push({ workflowId: draft.workflowId, action: 'created', issueNumber: created.number })
        continue
      }
      if (state === 'closed') {
        save(projectId, repo, { ...draft, bodyDigest: link?.body_digest ?? 'unsynced' }, number, 'closed', by, now())
        outcomes.push({
          workflowId: draft.workflowId,
          action: 'closed-remotely',
          issueNumber: number,
          reason: 'The issue is closed on GitHub. It was left closed and the finding here is unchanged.',
        })
        continue
      }
      if (!adopted && link && link.body_digest === draft.bodyDigest && byNumber.has(number)) {
        outcomes.push({ workflowId: draft.workflowId, action: 'unchanged', issueNumber: number })
        continue
      }
      await client.update(repo, number, { title: draft.title, body: draft.body })
      save(projectId, repo, draft, number, 'open', by, now())
      outcomes.push({ workflowId: draft.workflowId, action: adopted ? 'adopted' : 'updated', issueNumber: number })
    } catch (error) {
      if (error instanceof IssueClientError && error.kind === 'not-found' && links.has(draft.workflowId)) {
        outcomes.push({
          workflowId: draft.workflowId,
          action: 'failed',
          issueNumber: links.get(draft.workflowId)?.issue_number,
          reason: 'The issue no longer exists on GitHub. The link was kept; the finding here is unchanged.',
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
      tx.all<{ repo: string; workflow_id: string; issue_number: number; remote_state: string; synced_at: number }>(
        "SELECT repo, workflow_id, issue_number, remote_state, synced_at FROM issue_links WHERE project_id = ? AND provider = 'github' ORDER BY synced_at DESC LIMIT 500",
        projectId
      )
    )
    .map((row) => ({
      repo: row.repo,
      workflowId: row.workflow_id,
      issueNumber: row.issue_number,
      remoteState: row.remote_state,
      syncedAt: row.synced_at,
    }))
}
