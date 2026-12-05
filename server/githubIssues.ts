import { ISSUE_LABEL, REPOSITORY } from '../src/lib/issueHandoff'
import { redactSecretsInText } from '../src/lib/secretPatterns'
import { getIssueConfig } from './runtimeConfig'
import { ProjectError } from './projectStore'
import {
  IssueClientError,
  listIssueLinks,
  previewIssues as previewWith,
  publishIssues as publishWith,
  type IssueClient,
  type IssuePreview,
  type IssueProvider,
  type PublishResult,
  type RemoteIssue,
} from './issuePublisher'

/**
 * GitHub as an issue tracker for the publisher in `issuePublisher.ts`. Only `https://api.github.com` is contacted, redirects
 * are not followed, and the credential is the operator's fine-grained token for one project and one repository.
 */
export { IssueClientError, listIssueLinks }
export type { IssueClient, IssuePreview, PublishResult, RemoteIssue }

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

function checkRepository(projectId: string, repo: unknown): string {
  if (typeof repo !== 'string' || !REPOSITORY.test(repo)) throw new ProjectError(400, 'The repository must be written as owner/name.')
  const config = getIssueConfig()
  if (!config.repos.includes(repo)) throw new ProjectError(400, 'This repository is not on the operator allowlist (GITHUB_ISSUE_REPOS).')
  if (!config.tokens.some((entry) => entry.projectId === projectId && entry.repo === repo))
    throw new ProjectError(400, 'No credential is configured for this project and repository (GITHUB_ISSUE_TOKENS).')
  return repo
}

export const githubProvider: IssueProvider = {
  name: 'github',
  checkRepository,
  client: (projectId, repo) =>
    githubClient(getIssueConfig().tokens.find((entry) => entry.projectId === projectId && entry.repo === repo)?.token as string),
}

export const previewIssues = (projectId: string, repo: unknown, workflowIds: unknown): IssuePreview =>
  previewWith(githubProvider, projectId, repo, workflowIds)

export const publishIssues = (
  projectId: string,
  input: { repo: unknown; workflowIds: unknown; previewDigest: unknown },
  by: string,
  options: { client?: IssueClient; now?: () => number } = {}
): Promise<PublishResult> => publishWith(githubProvider, projectId, input, by, options)
