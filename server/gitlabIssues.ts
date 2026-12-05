import { ISSUE_LABEL } from '../src/lib/issueHandoff'
import { redactSecretsInText } from '../src/lib/secretPatterns'
import { getGitLabTargets, getWebhookPolicy } from './runtimeConfig'
import { ProjectError } from './projectStore'
import {
  IssueClientError,
  previewIssues as previewWith,
  publishIssues as publishWith,
  type IssueClient,
  type IssuePreview,
  type IssueProvider,
  type PublishResult,
  type RemoteIssue,
} from './issuePublisher'
import { OutboundRefused, pinnedRequest, type PinnedTransport } from './pinnedHttp'
import type { Lookup } from './webhooks'

/**
 * GitLab (gitlab.com or a self-managed instance) as an issue tracker for the publisher in `issuePublisher.ts`. The
 * repository is written `host/group/project`. Every request goes through the pinned outbound path: https only, the host the
 * operator configured, public addresses unless the host is named internal, the connection made to the checked address, no
 * redirects, a timeout and a size cap. The credential is a project access token for that one GitLab project.
 */
const PAGE_LIMIT = 5
const PROJECT_REF = /^([a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?)\/([A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+){1,9})$/

export function splitRepository(repo: string): { host: string; path: string } | null {
  const match = repo.match(PROJECT_REF)
  return match ? { host: match[1], path: match[3] } : null
}

export interface GitLabDeps {
  lookup?: Lookup
  transport?: PinnedTransport
}

export function gitlabClient(target: { host: string; token: string }, deps: GitLabDeps = {}): IssueClient {
  const internal = getWebhookPolicy().internalHosts.includes(target.host)
  async function call(
    method: 'GET' | 'POST' | 'PUT',
    repo: string,
    path: string,
    body?: unknown
  ): Promise<{ json: unknown; nextPage: boolean }> {
    const parts = splitRepository(repo)
    if (!parts) throw new IssueClientError('invalid', 'The GitLab project is not valid.')
    let response
    try {
      response = await pinnedRequest(
        { host: target.host, internal },
        {
          url: `https://${target.host}/api/v4/projects/${encodeURIComponent(parts.path)}${path}`,
          method,
          headers: {
            'PRIVATE-TOKEN': target.token,
            Accept: 'application/json',
            'User-Agent': 'PostScope-Issues/1',
            ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        },
        deps
      )
    } catch (error) {
      if (error instanceof OutboundRefused) throw new IssueClientError('invalid', `Not sent: ${error.message}.`)
      throw new IssueClientError(
        'unavailable',
        redactSecretsInText(
          error instanceof Error && error.message === 'timeout' ? 'GitLab did not answer in time.' : 'GitLab could not be reached.'
        )
      )
    }
    const retryAfter = Number(response.headers['retry-after'] ?? '')
    const { status } = response
    if (status >= 300 && status < 400) throw new IssueClientError('invalid', 'GitLab answered with a redirect, which is not followed.')
    if (status === 429)
      throw new IssueClientError(
        'rate-limit',
        'GitLab is rate limiting this credential.',
        Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : undefined
      )
    if (status === 401 || status === 403)
      throw new IssueClientError('denied', 'GitLab refused the credential or it cannot manage issues in this project.')
    if (status === 404 || status === 410)
      throw new IssueClientError('not-found', 'The GitLab project or issue was not found, or the credential cannot see it.')
    if (status === 400 || status === 422) throw new IssueClientError('invalid', 'GitLab rejected the issue.')
    if (status >= 500) throw new IssueClientError('unavailable', `GitLab failed (${status}).`)
    if (status < 200 || status >= 300) throw new IssueClientError('invalid', `GitLab answered ${status}.`)
    try {
      return { json: response.text ? JSON.parse(response.text) : null, nextPage: Boolean(response.headers['x-next-page']) }
    } catch {
      throw new IssueClientError('invalid', 'GitLab answered with something that is not JSON.')
    }
  }
  const shape = (raw: unknown): RemoteIssue => {
    const item = raw as { iid?: unknown; state?: unknown; description?: unknown }
    if (typeof item?.iid !== 'number') throw new IssueClientError('invalid', 'GitLab answered with something that is not an issue.')
    return {
      number: item.iid,
      state: item.state === 'closed' ? 'closed' : 'open',
      body: typeof item.description === 'string' ? item.description : null,
    }
  }
  return {
    async listLabeled(repo) {
      const found: RemoteIssue[] = []
      for (let page = 1; page <= PAGE_LIMIT; page += 1) {
        const { json, nextPage } = await call('GET', repo, `/issues?labels=${ISSUE_LABEL}&state=all&scope=all&per_page=100&page=${page}`)
        if (!Array.isArray(json)) throw new IssueClientError('invalid', 'GitLab answered with something that is not a list.')
        for (const item of json) found.push(shape(item))
        if (json.length < 100 || !nextPage) break
      }
      return found
    },
    async create(repo, issue) {
      return shape(
        (await call('POST', repo, '/issues', { title: issue.title, description: issue.body, labels: issue.labels.join(',') })).json
      )
    },
    async update(repo, number, issue) {
      return shape((await call('PUT', repo, `/issues/${number}`, { title: issue.title, description: issue.body })).json)
    },
  }
}

function checkRepository(projectId: string, repo: unknown): string {
  const parts = typeof repo === 'string' ? splitRepository(repo) : null
  if (typeof repo !== 'string' || !parts) throw new ProjectError(400, 'The GitLab project must be written as host/group/project.')
  const target = getGitLabTargets().find((entry) => entry.projectId === projectId && entry.host === parts.host && entry.path === parts.path)
  if (!target) throw new ProjectError(400, 'This GitLab project is not configured for this PostScope project (GITLAB_ISSUE_TARGETS).')
  return repo
}

export const gitlabProvider: IssueProvider = {
  name: 'gitlab',
  checkRepository,
  client(projectId, repo) {
    const parts = splitRepository(repo) as { host: string; path: string }
    const target = getGitLabTargets().find(
      (entry) => entry.projectId === projectId && entry.host === parts.host && entry.path === parts.path
    )
    return gitlabClient({ host: parts.host, token: (target as { token: string }).token })
  },
}

export const previewGitLabIssues = (projectId: string, repo: unknown, workflowIds: unknown): IssuePreview =>
  previewWith(gitlabProvider, projectId, repo, workflowIds)

export const publishGitLabIssues = (
  projectId: string,
  input: { repo: unknown; workflowIds: unknown; previewDigest: unknown },
  by: string,
  options: { client?: IssueClient; now?: () => number } = {}
): Promise<PublishResult> => publishWith(gitlabProvider, projectId, input, by, options)
