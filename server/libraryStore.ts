import { protectedRecords } from './retention'
import { recordAudit } from './auditLog'
import crypto from 'node:crypto'
import { INPUT_LIMITS, jsonNestingDepth, utf8ByteLength } from '../src/lib/inputLimits'
import fs from 'node:fs/promises'
import { AsyncLocalStorage } from 'node:async_hooks'
import path from 'node:path'
import {
  getDataDir,
  getLibraryDir,
  getLibraryEncryption,
  getLibraryLimits,
  getMaxCollectionBytes,
  getStorageMinFreeBytes,
} from './runtimeConfig'
import { freeBytes } from './readiness'
import { log } from './logger'
import { DecryptionError, decryptRecord, encryptRecord, isEnvelope, keyedHash, warnOnce, type EncryptionKeys } from './libraryCrypto'

export interface StoredCollectionMeta {
  id: string
  name: string
  requestCount: number
  savedAt: number
  sizeBytes: number
  contentHash: string
  /** True when the save matched an existing collection with identical content. */
  deduplicated?: boolean
  /** Number of credentials scrubbed on the server (LIBRARY_REDACT_SECRETS). */
  redactedCount?: number
  /** Signed-in user reported by the trusted reverse proxy when the collection was saved (TRUSTED_USER_HEADER). */
  savedBy?: string
}

export interface StoredCollection extends StoredCollectionMeta {
  rawJson: string
}

export class LibraryError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message)
    this.name = 'LibraryError'
  }
}

/** Collection ids are server-generated UUIDs; anything else is rejected before touching the filesystem. */
const ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const MAX_NAME_LENGTH = 200

export function isValidCollectionId(id: string): boolean {
  return ID_PATTERN.test(id)
}

function collectionPath(dir: string, id: string): string {
  if (!isValidCollectionId(id)) throw new LibraryError(400, 'Invalid collection id.')
  return path.join(dir, `${id.toLowerCase()}.json`)
}

export function hashContent(raw: string): string {
  return crypto.createHash('sha256').update(raw).digest('hex')
}

/**
 * Hash used to spot duplicate saves. With encryption on it is an HMAC keyed with the encryption key, so a stolen
 * metadata cache or API listing cannot be used to confirm that a known collection is stored.
 */
function contentHashFor(raw: string, keys: EncryptionKeys | null): string {
  return keys ? keyedHash(raw, keys.current) : hashContent(raw)
}

/** Keys for this request, `null` when encryption is off. A configured but unusable key stops saves instead of storing plaintext. */
function activeKeys(): EncryptionKeys | null {
  const state = getLibraryEncryption()
  if (!state.enabled) return null
  if ('error' in state) {
    warnOnce('library-key', `Library encryption is misconfigured: ${state.error}`)
    throw new LibraryError(500, 'Library encryption is misconfigured. An operator must fix LIBRARY_ENCRYPTION_KEY.')
  }
  return state.keys
}

/** What encryption looks like right now, for the startup banner and the config endpoint. */
export function libraryEncryptionStatus(): { enabled: boolean; keyId?: string; error?: string } {
  const state = getLibraryEncryption()
  if (!state.enabled) return { enabled: false }
  if ('error' in state) return { enabled: true, error: state.error }
  return { enabled: true, keyId: state.keys.current.id }
}

/** Control, zero-width, and bidi-override characters (used for spoofing names in lists). */
function isUnsafeNameChar(code: number): boolean {
  return (
    code <= 0x1f ||
    (code >= 0x7f && code <= 0x9f) ||
    (code >= 0x200b && code <= 0x200f) ||
    (code >= 0x2028 && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069) ||
    code === 0xfeff
  )
}

/** Strips control characters and collapses whitespace so names render safely in lists and logs. */
export function sanitizeCollectionName(name: unknown): string {
  const text = typeof name === 'string' ? name : ''
  const cleaned = [...text]
    .map((char) => (isUnsafeNameChar(char.codePointAt(0) ?? 0) ? ' ' : char))
    .join('')
    .replace(/\s+/g, ' ')
    .trim()
  return (cleaned || 'Untitled collection').slice(0, MAX_NAME_LENGTH)
}

/** Counts request items exactly like the client parser (items that carry a `request`). */
export function countRequests(json: unknown): number {
  let count = 0
  const stack: Array<{ items: unknown; depth: number }> = [{ items: (json as { item?: unknown })?.item, depth: 0 }]
  while (stack.length) {
    const { items, depth } = stack.pop()!
    if (!Array.isArray(items) || depth > 100) continue
    for (const item of items) {
      if (!item || typeof item !== 'object') continue
      const record = item as { request?: unknown; item?: unknown }
      if (record.request) count += 1
      if (record.item) stack.push({ items: record.item, depth: depth + 1 })
    }
  }
  return count
}

export function assertPostmanCollection(json: unknown): void {
  if (!json || typeof json !== 'object' || Array.isArray(json) || !Array.isArray((json as { item?: unknown }).item)) {
    throw new LibraryError(422, 'rawJson must be a Postman collection with an item array.')
  }
}

// ---------------------------------------------------------------------------
// Metadata cache: listing never re-reads every (possibly multi-MB) collection file.
// ---------------------------------------------------------------------------

interface CacheState {
  dir: string
  items: Map<string, StoredCollectionMeta>
  /** Unreadable files, remembered so they are not re-parsed (and re-logged) on every listing. */
  unreadable: Set<string>
}

const caches = new Map<string, CacheState>()
const scope = new AsyncLocalStorage<string>()

/**
 * Runs library operations inside one project. Every project has its own directory (and its own cache), so a lookup,
 * a duplicate check, a listing or a prune can never see another project's records, whatever id the caller guessed.
 * Outside a scope the legacy directory is used (single library deployments and the migration in V0.3.25).
 */
export function withLibraryScope<T>(projectId: string | null, task: () => Promise<T>): Promise<T> {
  if (projectId === null) return task()
  if (!/^prj_[0-9a-f]{16}$/.test(projectId)) throw new LibraryError(400, 'Invalid project id.')
  return scope.run(projectId, task)
}

/** The project the current operation runs in, or null for the legacy library. */
export function currentLibraryProject(): string | null {
  return scope.getStore() ?? null
}

function currentDir(): string {
  const projectId = scope.getStore()
  return projectId ? path.join(getLibraryDir(), 'projects', projectId) : getLibraryDir()
}
let mutationQueue: Promise<unknown> = Promise.resolve()

/** Serializes writes/deletes/pruning so concurrent requests cannot interleave filesystem changes. */
function serialize<T>(task: () => Promise<T>): Promise<T> {
  const run = mutationQueue.then(task, task)
  mutationQueue = run.catch(() => undefined)
  return run
}

/** Resolves once every queued mutation has finished (used for graceful shutdown). */
export function flushLibraryWrites(): Promise<void> {
  return mutationQueue.then(() => undefined)
}

async function ensureDir(dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
}

function toMeta(record: StoredCollection): StoredCollectionMeta {
  return {
    id: record.id,
    name: record.name,
    requestCount: record.requestCount,
    savedAt: record.savedAt,
    sizeBytes: record.sizeBytes,
    contentHash: record.contentHash,
    ...(record.redactedCount ? { redactedCount: record.redactedCount } : {}),
    ...(record.savedBy ? { savedBy: record.savedBy } : {}),
  }
}

function isStoredCollection(value: unknown, id: string): value is StoredCollection {
  if (!value || typeof value !== 'object') return false
  const record = value as Partial<StoredCollection>
  return (
    typeof record.rawJson === 'string' &&
    typeof record.name === 'string' &&
    typeof record.savedAt === 'number' &&
    typeof record.id === 'string' &&
    record.id.toLowerCase() === id.toLowerCase()
  )
}

async function readRecord(dir: string, id: string): Promise<StoredCollection | null> {
  let raw: string
  try {
    raw = await fs.readFile(collectionPath(dir, id), 'utf8')
  } catch {
    return null
  }
  try {
    let parsed = JSON.parse(raw) as unknown
    if (isEnvelope(parsed)) {
      const state = getLibraryEncryption()
      if (!state.enabled || 'error' in state) {
        warnOnce(
          'library-encrypted-no-key',
          'The library contains encrypted records but no usable LIBRARY_ENCRYPTION_KEY is configured; they are skipped.'
        )
        return null
      }
      try {
        parsed = JSON.parse(decryptRecord(parsed, id, state.keys)) as unknown
      } catch (error) {
        if (error instanceof DecryptionError) {
          log.warn('Skipping library record that cannot be decrypted', { id, reason: error.message })
          return null
        }
        throw error
      }
    }
    const record = parsed
    if (!isStoredCollection(record, id)) {
      log.warn('Skipping malformed library record', { id })
      return null
    }
    return {
      ...record,
      requestCount: typeof record.requestCount === 'number' ? record.requestCount : 0,
      sizeBytes: typeof record.sizeBytes === 'number' ? record.sizeBytes : record.rawJson.length,
      contentHash: typeof record.contentHash === 'string' ? record.contentHash : hashContent(record.rawJson),
    }
  } catch {
    log.warn('Skipping unreadable library record', { id })
    return null
  }
}

/**
 * Reconciles cached metadata with the directory listing. Only file names are read on each call;
 * record contents are parsed once per new file (records are immutable after they are written).
 */
async function loadCache(): Promise<CacheState> {
  const dir = currentDir()
  await ensureDir(dir)
  let state = caches.get(dir)
  if (!state) {
    state = { dir, items: new Map(), unreadable: new Set() }
    caches.set(dir, state)
  }

  const present = new Set<string>()
  for (const file of await fs.readdir(dir)) {
    if (!file.endsWith('.json')) continue
    const id = file.slice(0, -'.json'.length).toLowerCase()
    if (!isValidCollectionId(id)) continue
    present.add(id)
    if (state.items.has(id) || state.unreadable.has(id)) continue
    const record = await readRecord(dir, id)
    if (record) state.items.set(id, toMeta(record))
    else state.unreadable.add(id)
  }
  for (const id of state.items.keys()) if (!present.has(id)) state.items.delete(id)
  for (const id of state.unreadable) if (!present.has(id)) state.unreadable.delete(id)
  return state
}

/** Test hook: forget cached metadata (e.g. after DATA_DIR changes). */
export function resetLibraryCache(): void {
  caches.clear()
}

async function writeAtomic(filePath: string, contents: string): Promise<void> {
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`
  await fs.writeFile(tmp, contents, { encoding: 'utf8', mode: 0o600 })
  try {
    await fs.rename(tmp, filePath)
  } catch (error) {
    await fs.rm(tmp, { force: true })
    throw error
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export async function listCollections(): Promise<StoredCollectionMeta[]> {
  const state = await loadCache()
  return [...state.items.values()].sort((a, b) => b.savedAt - a.savedAt)
}

export type ListSort = 'saved' | 'name' | 'size'

export interface ListQuery {
  /** Case-insensitive text the name must contain. */
  q?: string
  sort?: ListSort
  order?: 'asc' | 'desc'
  limit?: number
  cursor?: string | null
  /** Only these record ids (for example the ones with a tag). */
  onlyIds?: Set<string>
  /** Never these record ids (for example superseded revisions). */
  excludeIds?: Set<string>
}

export interface ListPage {
  items: StoredCollectionMeta[]
  /** Pass back as `cursor` for the next page; null on the last page. */
  nextCursor: string | null
  /** Records matching the search in this scope (never counts anything outside it). */
  total: number
}

export const DEFAULT_PAGE_SIZE = 25
export const MAX_PAGE_SIZE = 100

const sortKey = (item: StoredCollectionMeta, sort: ListSort): string | number =>
  sort === 'name' ? item.name.toLowerCase() : sort === 'size' ? item.sizeBytes : item.savedAt

function compareEntries(a: StoredCollectionMeta, b: StoredCollectionMeta, sort: ListSort, order: 'asc' | 'desc'): number {
  const x = sortKey(a, sort)
  const y = sortKey(b, sort)
  const base = x < y ? -1 : x > y ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0
  return order === 'asc' ? base : -base
}

/**
 * One page of the scope's records, in a stable order (the sort field, then the id). The cursor names the last record
 * returned (keyset paging), so records added or removed while someone pages never cause a record to be skipped or shown
 * twice. A cursor made for another sort or order is refused.
 */
export async function listCollectionsPage(query: ListQuery = {}): Promise<ListPage> {
  const sort: ListSort = query.sort ?? 'saved'
  const order = query.order ?? (sort === 'name' ? 'asc' : 'desc')
  if (!['saved', 'name', 'size'].includes(sort) || !['asc', 'desc'].includes(order)) throw new LibraryError(400, 'Invalid sort.')
  const limit = Math.min(Math.max(Math.floor(query.limit ?? DEFAULT_PAGE_SIZE) || DEFAULT_PAGE_SIZE, 1), MAX_PAGE_SIZE)
  const needle = (query.q ?? '').trim().toLowerCase().slice(0, 100)

  let after: { key: string | number; id: string } | null = null
  if (query.cursor) {
    try {
      const parsed = JSON.parse(Buffer.from(query.cursor, 'base64url').toString('utf8')) as {
        s: string
        o: string
        k: string | number
        i: string
      }
      if (
        parsed.s !== sort ||
        parsed.o !== order ||
        typeof parsed.i !== 'string' ||
        !(typeof parsed.k === 'string' || typeof parsed.k === 'number')
      )
        throw new Error('mismatch')
      after = { key: parsed.k, id: parsed.i }
    } catch {
      throw new LibraryError(400, 'Invalid cursor.')
    }
  }

  const state = await loadCache()
  const matching = [...state.items.values()]
    .filter((item) => !needle || item.name.toLowerCase().includes(needle))
    .filter((item) => !query.onlyIds || query.onlyIds.has(item.id))
    .filter((item) => !query.excludeIds?.has(item.id))
    .sort((a, b) => compareEntries(a, b, sort, order))
  const start = after
    ? matching.findIndex((item) => {
        const probe = {
          ...item,
          id: after.id,
          name: sort === 'name' ? String(after.key) : item.name,
          savedAt: sort === 'saved' ? Number(after.key) : item.savedAt,
          sizeBytes: sort === 'size' ? Number(after.key) : item.sizeBytes,
        }
        return compareEntries(item, probe, sort, order) > 0
      })
    : 0
  const rest = start === -1 ? [] : matching.slice(start)
  const items = rest.slice(0, limit)
  const last = items[items.length - 1]
  const nextCursor =
    rest.length > limit && last
      ? Buffer.from(JSON.stringify({ s: sort, o: order, k: sortKey(last, sort), i: last.id })).toString('base64url')
      : null
  return { items, nextCursor, total: matching.length }
}

export async function getCollection(id: string): Promise<StoredCollection | null> {
  if (!isValidCollectionId(id)) return null
  return readRecord(currentDir(), id)
}

export interface SaveOptions {
  /** Optional transform applied before hashing/storing (server-side secret redaction). */
  transform?: (json: unknown) => { json: unknown; redactedCount: number }
  /** Signed-in user from the trusted proxy, stored as `savedBy`. */
  savedBy?: string | null
}

/** A write that failed because of the volume, in words a person can act on. Anything else is passed on unchanged. */
function storageFailure(error: unknown): unknown {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  if (code === 'ENOSPC' || code === 'EDQUOT')
    return new LibraryError(507, 'The server is out of disk space, so this could not be saved. Ask an administrator to free space.')
  if (code === 'EROFS' || code === 'EACCES' || code === 'EPERM')
    return new LibraryError(
      503,
      'The library cannot be written to right now (read-only or no permission). Ask an administrator to check the data volume.'
    )
  return error
}

export async function saveCollection(
  rawJson: string,
  name: string,
  _requestCount?: number,
  options: SaveOptions = {}
): Promise<StoredCollectionMeta> {
  if (typeof rawJson !== 'string' || !rawJson.trim()) throw new LibraryError(400, 'rawJson is required.')
  const maxBytes = getMaxCollectionBytes()
  if (utf8ByteLength(rawJson) > maxBytes) throw new LibraryError(413, 'Collection is too large to store.')
  if (jsonNestingDepth(rawJson) > INPUT_LIMITS.jsonDepth)
    throw new LibraryError(400, `INPUT_TOO_DEEP: Collection is nested more than ${INPUT_LIMITS.jsonDepth} levels deep.`)

  let json: unknown
  try {
    json = JSON.parse(rawJson)
  } catch {
    throw new LibraryError(422, 'rawJson is not valid JSON.')
  }
  assertPostmanCollection(json)

  let stored = rawJson
  let redactedCount = 0
  if (options.transform) {
    const result = options.transform(json)
    redactedCount = result.redactedCount
    if (redactedCount > 0) {
      json = result.json
      stored = JSON.stringify(json, null, 2)
    }
  }

  const keys = activeKeys()
  const contentHash = contentHashFor(stored, keys)
  const requestCount = countRequests(json)
  const safeName = sanitizeCollectionName(name)

  return serialize(async () => {
    const state = await loadCache()
    const existing = [...state.items.values()].find((item) => item.contentHash === contentHash)
    if (existing) return { ...existing, deduplicated: true }

    const free = await freeBytes()
    if (free !== null && free < getStorageMinFreeBytes())
      throw new LibraryError(507, 'The server is almost out of disk space, so nothing can be saved. Ask an administrator to free space.')

    const { maxTotalBytes } = getLibraryLimits()
    if (maxTotalBytes > 0) {
      const used = [...state.items.values()].reduce((sum, item) => sum + item.sizeBytes, 0)
      if (used + stored.length > maxTotalBytes) {
        throw new LibraryError(
          507,
          'Library storage quota is full. Remove saved collections or ask an operator to raise LIBRARY_MAX_TOTAL_MB.'
        )
      }
    }

    const record: StoredCollection = {
      id: crypto.randomUUID(),
      name: safeName,
      rawJson: stored,
      requestCount,
      savedAt: Date.now(),
      sizeBytes: stored.length,
      contentHash,
      ...(redactedCount ? { redactedCount } : {}),
      ...(options.savedBy ? { savedBy: options.savedBy } : {}),
    }

    try {
      await ensureDir(state.dir)
      const serialized = JSON.stringify(record)
      await writeAtomic(
        collectionPath(state.dir, record.id),
        keys ? JSON.stringify(encryptRecord(serialized, record.id, keys.current)) : serialized
      )
    } catch (error) {
      throw storageFailure(error)
    }
    state.items.set(record.id, toMeta(record))
    await pruneUnlocked()
    return toMeta(record)
  })
}

export async function deleteCollection(id: string): Promise<boolean> {
  if (!isValidCollectionId(id)) return false
  return serialize(async () => {
    const state = await loadCache()
    try {
      await fs.unlink(collectionPath(state.dir, id))
    } catch {
      return false
    }
    state.items.delete(id.toLowerCase())
    return true
  })
}

async function pruneUnlocked(now = Date.now()): Promise<number> {
  const { maxItems, retentionDays } = getLibraryLimits()
  if (maxItems <= 0 && retentionDays <= 0) return 0
  const state = await loadCache()
  const sorted = [...state.items.values()].sort((a, b) => b.savedAt - a.savedAt)
  const cutoff = retentionDays > 0 ? now - retentionDays * 86_400_000 : -Infinity
  // Inside a project, approved versions and the newest version of each collection outlive the library limits.
  const project = scope.getStore()
  const keep = project ? protectedRecords(project) : new Map()
  const doomed = sorted.filter(
    (item, index) => !keep.has(item.id.toLowerCase()) && (item.savedAt < cutoff || (maxItems > 0 && index >= maxItems))
  )

  let removed = 0
  for (const item of doomed) {
    try {
      // Recorded first: a record is not removed when its removal cannot be recorded.
      await recordAudit({ action: 'retention.prune', id: item.id, actor: 'system', ip: '' })
      await fs.unlink(collectionPath(state.dir, item.id))
      state.items.delete(item.id.toLowerCase())
      removed += 1
    } catch (error) {
      log.warn('Failed to prune library record', { id: item.id, error: error instanceof Error ? error.message : String(error) })
    }
  }
  if (removed) log.info('Pruned library collections', { removed, maxItems, retentionDays })
  return removed
}

/** Applies LIBRARY_MAX_ITEMS / LIBRARY_RETENTION_DAYS. Run after saves and by the background job. */
export function pruneLibrary(now = Date.now()): Promise<number> {
  return serialize(async () => {
    let removed = await pruneUnlocked(now)
    let projects: string[] = []
    try {
      projects = await fs.readdir(path.join(getLibraryDir(), 'projects'))
    } catch {
      /* no project directories yet */
    }
    for (const projectId of projects) {
      if (/^prj_[0-9a-f]{16}$/.test(projectId)) removed += await scope.run(projectId, () => pruneUnlocked(now))
    }
    return removed
  })
}

/** Removes temp files left behind by a crash mid-write. */
export async function cleanupTempFiles(maxAgeMs = 3_600_000): Promise<number> {
  const dir = currentDir()
  let removed = 0
  try {
    for (const file of await fs.readdir(dir)) {
      if (!file.endsWith('.tmp')) continue
      const filePath = path.join(dir, file)
      const stat = await fs.stat(filePath)
      if (Date.now() - stat.mtimeMs > maxAgeMs) {
        await fs.rm(filePath, { force: true })
        removed += 1
      }
    }
  } catch {
    /* directory may not exist yet */
  }
  return removed
}

/** Health probe: confirms the data volume is writable (probe file lives in DATA_DIR, outside the library). */
export async function checkLibraryWritable(): Promise<boolean> {
  try {
    await ensureDir(getLibraryDir())
    const probe = path.join(getDataDir(), `.health-${process.pid}.tmp`)
    await fs.writeFile(probe, 'ok', { mode: 0o600 })
    await fs.rm(probe, { force: true })
    return true
  } catch {
    return false
  }
}
