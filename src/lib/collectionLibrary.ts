import { withReference } from './errorReference'
import { downloadTextFile } from './download'
import { clearCollectionSession } from './collectionSession'
import { getSelectedProject } from './teamProject'

export interface SavedCollectionMeta {
  id: string
  name: string
  requestCount: number
  savedAt: number
  sizeBytes: number
  contentHash: string
  /** Set by the server when an identical collection already existed. */
  deduplicated?: boolean
  /** Credentials scrubbed by the server before storing (LIBRARY_REDACT_SECRETS). */
  redactedCount?: number
  /** User reported by the operator's trusted reverse proxy when the collection was saved. */
  savedBy?: string
}

export interface SavedCollection extends SavedCollectionMeta {
  rawJson: string
}

const API_BASE = '/api/collections'
const MAX_COLLECTION_BYTES = 15_000_000
const REQUEST_TIMEOUT_MS = 30_000

let csrfToken: string | null = null

/** With OIDC sign-in the server sends a CSRF token with the session; state changing calls must repeat it. */
async function csrfHeader(): Promise<Record<string, string>> {
  if (!csrfToken) {
    const res = await fetch('/api/me', { credentials: 'same-origin' })
    if (res.ok) csrfToken = ((await res.json()) as { csrfToken?: string }).csrfToken ?? null
  }
  return csrfToken ? { 'X-CSRF-Token': csrfToken } : {}
}

/** Where to send a person whose team session is missing or ended, set when the server answers 401 with a login URL. */
export const signInRequired = { url: null as string | null }

/** fetch with a timeout so a hung server never leaves the UI spinning forever. */
/** Library calls carry the selected project; the server refuses them without one once projects exist. */
function withProject(input: string): string {
  if (!input.startsWith('/api/collections')) return input
  const project = getSelectedProject()
  if (!project || input.includes('project=')) return input
  return `${input}${input.includes('?') ? '&' : '?'}project=${project}`
}

export async function request(input: string, init: RequestInit = {}, timeoutMs = REQUEST_TIMEOUT_MS): Promise<Response> {
  input = withProject(input)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const method = (init.method ?? 'GET').toUpperCase()
    const extra = method === 'GET' || method === 'HEAD' ? {} : await csrfHeader()
    const response = await fetch(input, {
      credentials: 'same-origin',
      ...init,
      headers: { ...(init.headers as Record<string, string> | undefined), ...extra },
      signal: controller.signal,
    })
    if (response.status === 401) {
      csrfToken = null
      // Access ended: nothing kept from the team session may stay on screen or in this tab.
      clearCollectionSession()
      window.dispatchEvent(new Event('postscope:access-lost'))
      try {
        const body = (await response.clone().json()) as { loginUrl?: string }
        signInRequired.url = typeof body.loginUrl === 'string' ? body.loginUrl : null
      } catch {
        signInRequired.url = null
      }
    }
    return response
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw new Error('The server did not respond in time.')
    throw error
  } finally {
    clearTimeout(timer)
  }
}

async function parseError(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { error?: string; requestId?: string }
    return typeof body.error === 'string' ? withReference(body.error, res.status, body.requestId) : res.statusText
  } catch {
    return res.statusText || 'Request failed'
  }
}

/** List collections stored on the app server (shared across all users). */
export async function listSavedCollections(): Promise<SavedCollectionMeta[]> {
  const res = await request(API_BASE)
  if (!res.ok) throw new Error(await parseError(res))
  const body = (await res.json()) as { collections?: SavedCollectionMeta[] }
  return Array.isArray(body.collections) ? body.collections : []
}

export async function getSavedCollection(id: string): Promise<SavedCollection | null> {
  const res = await request(`${API_BASE}/${encodeURIComponent(id)}`)
  if (res.status === 404 || res.status === 400) return null
  if (!res.ok) throw new Error(await parseError(res))
  return (await res.json()) as SavedCollection
}

export async function findLibraryIdForContent(rawJson: string): Promise<string | null> {
  const collections = await listSavedCollections()
  const data = new TextEncoder().encode(rawJson)
  const buf = await crypto.subtle.digest('SHA-256', data)
  const contentHash = Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
  return collections.find((item) => item.contentHash === contentHash)?.id ?? null
}

/** Save a collection to the app's filesystem storage (not the browser). */
export async function saveToLibrary(rawJson: string, name: string, requestCount: number): Promise<SavedCollectionMeta> {
  if (rawJson.length > MAX_COLLECTION_BYTES) {
    throw new Error('Collection is too large to store.')
  }

  const res = await request(API_BASE, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ rawJson, name, requestCount }),
  })

  if (!res.ok) throw new Error(await parseError(res))
  return (await res.json()) as SavedCollectionMeta
}

/**
 * Saves a repaired collection as a new revision of the logical collection `id`, naming the revision it was made from and,
 * when there was one, the sha256 of the repair plan. The server refuses it when a newer revision exists; nothing older is replaced.
 */
export async function saveRepairedRevision(
  id: string,
  rawJson: string,
  fromRevision: number,
  planDigest?: string
): Promise<{ id: string; collectionId: string; revision: number; repairedFrom: number }> {
  const res = await request(`${API_BASE}/${encodeURIComponent(id)}/repairs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ rawJson, fromRevision, ...(planDigest ? { planDigest } : {}) }),
  })
  if (!res.ok) throw new Error(await parseError(res))
  return (await res.json()) as { id: string; collectionId: string; revision: number; repairedFrom: number }
}

export async function removeFromLibrary(id: string): Promise<void> {
  const res = await request(`${API_BASE}/${encodeURIComponent(id)}`, { method: 'DELETE' })
  if (!res.ok) throw new Error(await parseError(res))
}

export function downloadCollectionJson(name: string, rawJson: string): void {
  const safeName = name.replace(/[^\w.-]+/g, '_') || 'collection'
  downloadTextFile(`${safeName}.postman_collection.json`, rawJson, 'application/json')
}

export function formatSavedAt(timestamp: number): string {
  const date = new Date(timestamp)
  const now = Date.now()
  const diffMs = now - timestamp
  const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24))

  if (diffDays === 0) {
    return new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(date)
  }
  if (diffDays === 1) return 'Yesterday'
  if (diffDays < 7) return `${diffDays} days ago`

  return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric' }).format(date)
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}
