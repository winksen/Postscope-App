import { createHash } from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'

/**
 * Opt-in retrieval of one Postman collection from the Postman API. This is the only code in the CLI that makes an outbound
 * request, and it runs only for the `postscope fetch postman` command. Every other command (`scan`, `diff`, `summarize`,
 * `repair`, `doctor`) works from local files and makes no network call.
 *
 * The API key is read from an environment variable the operator names, never from an argument (arguments appear in shell
 * history and process lists), and it is never written to the collection, the metadata or any message.
 */
export const POSTMAN_API_BASE = 'https://api.getpostman.com'
/** The only hosts a request or a redirect may go to. */
export const APPROVED_HOSTS: Record<string, string> = { us: 'api.getpostman.com', eu: 'api.eu.postman.com' }
export const MAX_REDIRECTS = 3
export const MAX_KEY_FILE_BYTES = 4096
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
  /** SHA-256 of the file as it is written, so a later edit of the file can be told apart from the source. */
  fileDigest: string
  fetchedAt: string
  bytes: number
}

/**
 * Why a fetch failed, so a scheduled job can tell a problem it should retry later from one that needs a person:
 * `rate-limit` and `unavailable` are temporary, `auth`, `not-found`, `refused`, `invalid` and `usage` are not.
 */
export type FetchFailureKind = 'usage' | 'refused' | 'auth' | 'not-found' | 'rate-limit' | 'unavailable' | 'invalid'

/** Exit codes of `postscope fetch postman`. 0 is success and 2 is a usage error, as for every command. */
export const FETCH_EXIT_CODES: Record<FetchFailureKind, number> = {
  usage: 2,
  refused: 2,
  auth: 10,
  'not-found': 11,
  'rate-limit': 12,
  unavailable: 13,
  invalid: 14,
}

export type FetchResult = { ok: true; text: string; metadata: FetchMetadata } | { ok: false; problem: string; kind: FetchFailureKind }

export interface FetchOptions {
  id: string
  apiKey: string
  fetchImpl?: typeof fetch
  now?: () => Date
  timeoutMs?: number
  maxBytes?: number
  /** `us` (default) or `eu`. Anything else is refused: the endpoint is never taken from user input. */
  region?: string
  /** Receives one scrubbed line per step (host, status). The key never appears in it. */
  debug?: (line: string) => void
}

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/

/** Removes the key from any text that may reach a terminal, a log or a file. */
export function scrub(text: string, apiKey: string): string {
  return apiKey ? text.split(apiKey).join('[key removed]') : text
}

/** True for an address that must never be contacted: loopback, private, link local (cloud metadata) and unspecified ranges. */
export function isPrivateAddress(host: string): boolean {
  const bare = host.replace(/^\[|\]$/g, '')
  const version = net.isIP(bare)
  if (version === 0) return /^(localhost|.*\.localhost|.*\.local|.*\.internal)$/i.test(bare)
  if (version === 4) {
    const [a, b] = bare.split('.').map(Number)
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    )
  }
  const lower = bare.toLowerCase()
  return (
    lower === '::' ||
    lower === '::1' ||
    lower.startsWith('fc') ||
    lower.startsWith('fd') ||
    lower.startsWith('fe8') ||
    lower.startsWith('fe9') ||
    lower.startsWith('fea') ||
    lower.startsWith('feb') ||
    lower.startsWith('::ffff:')
  )
}

/** Checks a URL against the approved endpoints. Returns the URL when allowed or the reason it is not. */
export function checkEndpoint(raw: string): { ok: true; url: URL } | { ok: false; reason: string } {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return { ok: false, reason: 'the address is not valid' }
  }
  if (url.protocol !== 'https:') return { ok: false, reason: 'only https addresses are allowed' }
  if (url.username || url.password) return { ok: false, reason: 'addresses with credentials are not allowed' }
  if (isPrivateAddress(url.hostname)) return { ok: false, reason: 'loopback, private and metadata addresses are never contacted' }
  if (!Object.values(APPROVED_HOSTS).includes(url.hostname.toLowerCase()))
    return { ok: false, reason: `the host ${url.hostname.slice(0, 60)} is not an approved Postman endpoint` }
  if (url.port && url.port !== '443') return { ok: false, reason: 'only the standard port is allowed' }
  return { ok: true, url }
}

/** Reads a key from a file the operator protects. A link, a large file and (where permissions exist) a file others can read are refused. */
export function readKeyFile(file: string): { ok: true; key: string } | { ok: false; problem: string } {
  let info: fs.Stats
  try {
    info = fs.lstatSync(file)
  } catch {
    return { ok: false, problem: 'The key file cannot be read.' }
  }
  if (info.isSymbolicLink()) return { ok: false, problem: 'The key file must not be a link.' }
  if (!info.isFile()) return { ok: false, problem: 'The key file is not a file.' }
  if (info.size > MAX_KEY_FILE_BYTES) return { ok: false, problem: 'The key file is too large.' }
  if (process.platform !== 'win32' && (info.mode & 0o077) !== 0)
    return { ok: false, problem: 'The key file can be read by other users. Restrict it with chmod 600.' }
  const key = fs.readFileSync(file, 'utf8').trim()
  if (!key || /\s/.test(key)) return { ok: false, problem: 'The key file must contain only the key.' }
  return { ok: true, key }
}

async function readCapped(response: Response, max: number): Promise<string | null> {
  const declared = Number(response.headers.get('content-length') ?? '')
  if (Number.isFinite(declared) && declared > max) return null
  if (!response.body) {
    const text = await response.text()
    return Buffer.byteLength(text) > max ? null : text
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > max) {
      await reader.cancel()
      return null
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks).toString('utf8')
}

export async function fetchPostmanCollection(options: FetchOptions): Promise<FetchResult> {
  const { id, apiKey } = options
  if (!ID_PATTERN.test(id))
    return { ok: false, kind: 'usage', problem: 'The collection id is not valid. Use the id or uid shown in Postman.' }
  if (!apiKey) return { ok: false, kind: 'usage', problem: 'No API key was provided.' }
  const host = APPROVED_HOSTS[options.region ?? 'us']
  if (!host) return { ok: false, kind: 'usage', problem: 'The region must be us or eu.' }
  const say = (line: string) => options.debug?.(scrub(line, apiKey))
  const doFetch = options.fetchImpl ?? fetch
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? FETCH_LIMITS.timeoutMs)
  try {
    let current = `https://${host}/collections/${encodeURIComponent(id)}`
    let response: Response | undefined
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const allowed = checkEndpoint(current)
      if (!allowed.ok) return { ok: false, kind: 'refused', problem: `The request was refused: ${allowed.reason}.` }
      const first = hop === 0 ? allowed.url.hostname : new URL(current).hostname
      say(`GET ${allowed.url.hostname}${allowed.url.pathname.startsWith('/collections/') ? '/collections/[id]' : ''}`)
      response = await doFetch(current, {
        method: 'GET',
        // The key goes only to the host it was sent to first; a redirect to another approved host would carry none.
        headers: { ...(first === host ? { 'X-API-Key': apiKey } : {}), Accept: 'application/json' },
        redirect: 'manual',
        signal: controller.signal,
      })
      say(`status ${response.status}`)
      if (response.status < 300 || response.status >= 400) break
      const location = response.headers.get('location')
      if (!location) return { ok: false, kind: 'invalid', problem: 'The service answered with a redirect that has no destination.' }
      if (hop === MAX_REDIRECTS) return { ok: false, kind: 'invalid', problem: 'The service redirected too many times.' }
      current = new URL(location, current).toString()
    }
    if (!response) return { ok: false, kind: 'unavailable', problem: 'No response was received.' }
    if (response.status === 401 || response.status === 403) return { ok: false, kind: 'auth', problem: 'The service refused the API key.' }
    if (response.status === 404)
      return { ok: false, kind: 'not-found', problem: 'The collection was not found, or the key cannot read it.' }
    if (response.status === 429)
      return { ok: false, kind: 'rate-limit', problem: 'The service is rate limiting this key. Try again later.' }
    if (!response.ok) return { ok: false, kind: 'unavailable', problem: `The service answered with status ${response.status}.` }
    const text = await readCapped(response, options.maxBytes ?? FETCH_LIMITS.maxBytes)
    if (text === null) return { ok: false, kind: 'invalid', problem: 'The response is larger than the allowed size.' }
    const bytes = Buffer.byteLength(text)
    let body: unknown
    try {
      body = JSON.parse(text)
    } catch {
      return { ok: false, kind: 'invalid', problem: 'The response is not JSON.' }
    }
    const collection = typeof body === 'object' && body !== null ? (body as { collection?: unknown }).collection : undefined
    if (typeof collection !== 'object' || collection === null || !Array.isArray((collection as { item?: unknown }).item))
      return { ok: false, kind: 'invalid', problem: 'The response does not contain a collection.' }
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
        fileDigest: `sha256:${createHash('sha256').update(exported).digest('hex')}`,
        fetchedAt: (options.now?.() ?? new Date()).toISOString(),
        bytes,
      },
    }
  } catch (error) {
    const aborted = error instanceof Error && error.name === 'AbortError'
    return {
      ok: false,
      kind: 'unavailable',
      problem: aborted
        ? 'The service did not answer in time.'
        : scrub(`The request failed: ${error instanceof Error ? error.message : 'unknown error'}`, apiKey),
    }
  } finally {
    clearTimeout(timer)
  }
}
