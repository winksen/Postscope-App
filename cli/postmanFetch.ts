import { createHash } from 'node:crypto'

/**
 * Opt-in retrieval of one Postman collection from the Postman API. This is the only code in the CLI that makes an outbound
 * request, and it runs only for the `postscope fetch postman` command. Every other command (`scan`, `diff`, `summarize`,
 * `repair`, `doctor`) works from local files and makes no network call.
 *
 * The API key is read from an environment variable the operator names, never from an argument (arguments appear in shell
 * history and process lists), and it is never written to the collection, the metadata or any message.
 */
export const POSTMAN_API_BASE = 'https://api.getpostman.com'
export const FETCH_LIMITS = { timeoutMs: 20_000, maxBytes: 10_000_000 } as const
export const DEFAULT_KEY_ENV = 'POSTMAN_API_KEY'

export interface FetchMetadata {
  source: 'postman-api'
  /** The collection id or uid that was requested. */
  sourceId: string
  /** SHA-256 of the exact bytes received, so an unchanged source gives the same digest on every retry. */
  digest: string
  /** `info.updatedAt` or the collection's own revision marker, when the API gives one. */
  revision?: string
  fetchedAt: string
  bytes: number
}

export type FetchResult = { ok: true; text: string; metadata: FetchMetadata } | { ok: false; problem: string }

export interface FetchOptions {
  id: string
  apiKey: string
  fetchImpl?: typeof fetch
  now?: () => Date
  timeoutMs?: number
  maxBytes?: number
}

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/

/** Removes the key from any text that may reach a terminal, a log or a file. */
export function scrub(text: string, apiKey: string): string {
  return apiKey ? text.split(apiKey).join('[key removed]') : text
}

export async function fetchPostmanCollection(options: FetchOptions): Promise<FetchResult> {
  const { id, apiKey } = options
  if (!ID_PATTERN.test(id)) return { ok: false, problem: 'The collection id is not valid. Use the id or uid shown in Postman.' }
  if (!apiKey) return { ok: false, problem: 'No API key was provided.' }
  const doFetch = options.fetchImpl ?? fetch
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? FETCH_LIMITS.timeoutMs)
  try {
    const response = await doFetch(`${POSTMAN_API_BASE}/collections/${encodeURIComponent(id)}`, {
      method: 'GET',
      headers: { 'X-API-Key': apiKey, Accept: 'application/json' },
      redirect: 'manual',
      signal: controller.signal,
    })
    if (response.status >= 300 && response.status < 400)
      return { ok: false, problem: 'The service answered with a redirect, which is not followed.' }
    if (response.status === 401 || response.status === 403) return { ok: false, problem: 'The service refused the API key.' }
    if (response.status === 404) return { ok: false, problem: 'The collection was not found, or the key cannot read it.' }
    if (response.status === 429) return { ok: false, problem: 'The service is rate limiting this key. Try again later.' }
    if (!response.ok) return { ok: false, problem: `The service answered with status ${response.status}.` }
    const text = await response.text()
    const bytes = Buffer.byteLength(text)
    if (bytes > (options.maxBytes ?? FETCH_LIMITS.maxBytes)) return { ok: false, problem: 'The response is larger than the allowed size.' }
    let body: unknown
    try {
      body = JSON.parse(text)
    } catch {
      return { ok: false, problem: 'The response is not JSON.' }
    }
    const collection = typeof body === 'object' && body !== null ? (body as { collection?: unknown }).collection : undefined
    if (typeof collection !== 'object' || collection === null || !Array.isArray((collection as { item?: unknown }).item))
      return { ok: false, problem: 'The response does not contain a collection.' }
    const info = (collection as { info?: { updatedAt?: unknown } }).info
    // The API wraps the collection as `{ "collection": ... }`; the file written is the collection itself, as a Postman export.
    const exported = JSON.stringify(collection, null, 2)
    return {
      ok: true,
      text: exported,
      metadata: {
        source: 'postman-api',
        sourceId: id,
        digest: `sha256:${createHash('sha256').update(text).digest('hex')}`,
        ...(typeof info?.updatedAt === 'string' ? { revision: info.updatedAt } : {}),
        fetchedAt: (options.now?.() ?? new Date()).toISOString(),
        bytes,
      },
    }
  } catch (error) {
    const aborted = error instanceof Error && error.name === 'AbortError'
    return {
      ok: false,
      problem: aborted
        ? 'The service did not answer in time.'
        : scrub(`The request failed: ${error instanceof Error ? error.message : 'unknown error'}`, apiKey),
    }
  } finally {
    clearTimeout(timer)
  }
}
