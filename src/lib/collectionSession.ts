import { readStorage, removeStorage, writeStorage } from './safeStorage'
import type { LoadedInput } from './loadedInput'
import type { BrunoInputFile } from './bruno/collection'

const STORAGE_KEY = 'postscope:collection-session'
const RETENTION_KEY = 'postscope:keep-session'
const MAX_BYTES = 4_500_000

/** How long a kept session copy stays in this tab's session storage. */
export const SESSION_TTL_MS = 60 * 60_000

/** Shown after a Bruno copy is restored when its folder had environment files, which are never kept. */
export const BRUNO_ENVIRONMENTS_NOT_KEPT = 'Bruno environments are not kept for refresh. Open the folder again to use them.'

/** What is stored. A Postman copy keeps the layout older versions wrote, without `format`; a Bruno copy has `format: 'bruno'`. */
type StoredSession =
  | {
      format?: undefined
      rawJson: string
      collectionName: string
      savedAt: number
      expiresAt?: number
      environments?: string[]
      activeEnvironment?: number
    }
  | {
      format: 'bruno'
      name: string
      files: BrunoInputFile[]
      /** The folder had environment files; they were left out of the copy. */
      environmentsOmitted?: boolean
      collectionName: string
      savedAt: number
      expiresAt?: number
    }

export interface CollectionSession {
  input: LoadedInput
  collectionName: string
  savedAt: number
  /** When the copy expires (milliseconds since the epoch). A copy without a valid expiry is treated as expired. */
  expiresAt?: number
  /** Postman only: the collection text, as stored by every version. */
  rawJson?: string
  /** Postman only: raw environment and globals exports loaded with the collection. */
  environments?: string[]
  /** Index of the selected environment inside the environments. Never set for Bruno, whose environments are not kept. */
  activeEnvironment?: number
  /** A line to show after the restore, such as `BRUNO_ENVIRONMENTS_NOT_KEPT`. */
  note?: string
}

const isEnvironmentPath = (path: string) => path.startsWith('environments/')

/** Keeping a copy for refresh is an explicit choice of the person at the keyboard; it is off until they turn it on. */
export function isSessionRetentionEnabled(): boolean {
  return readStorage(RETENTION_KEY) === 'true'
}

/** Turning retention off also removes any copy that is already stored. */
export function setSessionRetention(enabled: boolean): void {
  writeStorage(RETENTION_KEY, enabled ? 'true' : 'false')
  if (!enabled) clearCollectionSession()
}

/**
 * Keeps a copy of the input in this tab's session storage. A Bruno copy keeps the collection files but never the
 * `environments/` files. Returns the expiry of the stored copy, or null when nothing is stored (over the size limit or
 * the browser refused it). The older form with a raw Postman text and its environments is still accepted.
 */
export function saveCollectionSession(input: LoadedInput, collectionName: string, activeEnvironment?: number, now?: number): number | null
export function saveCollectionSession(
  rawJson: string,
  collectionName: string,
  environments?: readonly string[],
  activeEnvironment?: number,
  now?: number
): number | null
export function saveCollectionSession(
  source: LoadedInput | string,
  collectionName: string,
  second?: number | readonly string[],
  third?: number,
  fourth?: number
): number | null {
  let input: LoadedInput
  let activeEnvironment: number | undefined
  let now: number
  if (typeof source === 'string') {
    const environments = Array.isArray(second) ? (second as readonly string[]) : []
    input = { format: 'postman', rawJson: source, environments: [...environments] }
    activeEnvironment = third
    now = fourth ?? Date.now()
  } else {
    input = source
    activeEnvironment = typeof second === 'number' ? second : undefined
    now = third ?? Date.now()
  }
  const expiresAt = now + SESSION_TTL_MS
  let payload: StoredSession
  if (input.format === 'postman') {
    const { rawJson, environments } = input
    if (rawJson.length + environments.reduce((total, text) => total + text.length, 0) > MAX_BYTES) return null
    payload = {
      rawJson,
      collectionName,
      savedAt: now,
      expiresAt,
      ...(environments.length ? { environments: [...environments], activeEnvironment } : {}),
    }
  } else {
    const files = input.files.filter((file) => !isEnvironmentPath(file.path)).map((file) => ({ path: file.path, text: file.text }))
    if (files.reduce((total, file) => total + file.path.length + file.text.length, 0) > MAX_BYTES) return null
    payload = {
      format: 'bruno',
      name: input.name,
      files,
      ...(files.length < input.files.length ? { environmentsOmitted: true } : {}),
      collectionName,
      savedAt: now,
      expiresAt,
    }
  }
  return writeStorage(STORAGE_KEY, JSON.stringify(payload), 'session') ? expiresAt : null
}

const isBrunoFile = (value: unknown): value is BrunoInputFile =>
  typeof value === 'object' &&
  value !== null &&
  typeof (value as BrunoInputFile).path === 'string' &&
  typeof (value as BrunoInputFile).text === 'string'

/** Turns a stored object into a session, or null when it is not one this version can restore. */
function readStored(stored: StoredSession): CollectionSession | null {
  const base = { collectionName: stored.collectionName, savedAt: stored.savedAt, expiresAt: stored.expiresAt }
  if (stored.format === 'bruno') {
    if (typeof stored.name !== 'string' || !Array.isArray(stored.files) || !stored.files.length || !stored.files.every(isBrunoFile))
      return null
    const files = stored.files.filter((file) => !isEnvironmentPath(file.path)).map((file) => ({ path: file.path, text: file.text }))
    return {
      ...base,
      input: { format: 'bruno', name: stored.name, files },
      ...(stored.environmentsOmitted === true ? { note: BRUNO_ENVIRONMENTS_NOT_KEPT } : {}),
    }
  }
  if (stored.format !== undefined || typeof stored.rawJson !== 'string' || !stored.rawJson) return null
  const environments = Array.isArray(stored.environments)
    ? stored.environments.filter((text): text is string => typeof text === 'string')
    : []
  return {
    ...base,
    input: { format: 'postman', rawJson: stored.rawJson, environments },
    rawJson: stored.rawJson,
    environments,
    activeEnvironment: Number.isInteger(stored.activeEnvironment) ? stored.activeEnvironment : undefined,
  }
}

/** Reads the stored copy. An expired copy, or one from an older version without an expiry, is removed and not returned. */
export function loadCollectionSession(now = Date.now()): CollectionSession | null {
  const raw = readStorage(STORAGE_KEY, 'session')
  if (!raw) return null
  try {
    const stored = JSON.parse(raw) as StoredSession
    const session = stored && typeof stored === 'object' ? readStored(stored) : null
    if (!session) {
      removeStorage(STORAGE_KEY, 'session')
      return null
    }
    if (typeof session.expiresAt !== 'number' || !(session.expiresAt > now)) {
      removeStorage(STORAGE_KEY, 'session')
      return null
    }
    return session
  } catch {
    removeStorage(STORAGE_KEY, 'session')
    return null
  }
}

export function clearCollectionSession(): void {
  removeStorage(STORAGE_KEY, 'session')
}
