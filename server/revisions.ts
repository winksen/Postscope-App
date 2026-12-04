import crypto from 'node:crypto'
import type { StoredCollectionMeta } from './libraryStore'
import { getAppVersion } from './appVersion'
import type { Tx } from './metadataStore'
import { metadataDatabase, ProjectError } from './projectStore'

/**
 * Logical collections and immutable revisions. A logical collection has a name that can change; every import is a
 * revision that never changes: who imported it, when, from where, with which engine and with which environment files
 * (names and digests only, never values). Payloads stay in the library files; the revision id is the record id.
 * Revisions are recorded per project, so nothing here can relate records of two projects.
 */
export interface SourceInfo {
  kind: 'upload' | 'cli' | 'git' | 'api' | 'repair'
  path?: string
  revision?: string
  /** For a repair: the revision number it was made from and the sha256 of the repair plan, when there was one. */
  repairFrom?: number
  repairPlan?: string
}

export interface EnvironmentRef {
  name: string
  digest: string
}

export interface Provenance {
  importedBy: string
  source: SourceInfo
  engineVersion: string
  environments: EnvironmentRef[]
}

export interface RevisionInfo extends Provenance {
  id: string
  collectionId: string
  seq: number
  savedAt: number
  contentHash: string
  sizeBytes: number
  requestCount: number
  redactedCount: number
}

const KINDS = ['upload', 'cli', 'git', 'api']
const hasControl = (value: string) => [...value].some((char) => (char.codePointAt(0) as number) < 32 || char === '\u007f')

/** Provenance of a repaired revision, set by the server from the revision it was made from. A client cannot claim it on a plain upload. */
export function repairProvenance(importedBy: string, repairFrom: number, repairPlan?: string): Provenance {
  return {
    importedBy,
    source: { kind: 'repair', repairFrom, ...(repairPlan ? { repairPlan } : {}) },
    engineVersion: getAppVersion(),
    environments: [],
  }
}

/** Validates caller supplied provenance: bounded, printable, and environment entries are names with digests only. */
export function parseProvenance(input: { source?: unknown; environments?: unknown }, importedBy: string): Provenance {
  const bad = (message: string) => new ProjectError(400, message)
  const source: SourceInfo = { kind: 'upload' }
  if (input.source !== undefined) {
    const raw = input.source as Record<string, unknown>
    if (!raw || typeof raw !== 'object' || !KINDS.includes(String(raw.kind))) throw bad(`source.kind must be one of ${KINDS.join(', ')}.`)
    source.kind = raw.kind as SourceInfo['kind']
    for (const key of ['path', 'revision'] as const) {
      const value = raw[key]
      if (value === undefined) continue
      if (typeof value !== 'string' || value.length > 300 || hasControl(value))
        throw bad(`source.${key} is not a printable text of at most 300 characters.`)
      source[key] = value
    }
  }
  const environments: EnvironmentRef[] = []
  if (input.environments !== undefined) {
    if (!Array.isArray(input.environments) || input.environments.length > 50)
      throw bad('environments must be a list of at most 50 entries.')
    for (const entry of input.environments as Record<string, unknown>[]) {
      const name = entry?.name
      const digest = entry?.digest
      if (typeof name !== 'string' || !name || name.length > 100 || hasControl(name))
        throw bad('Every environment needs a printable name of at most 100 characters.')
      if (typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest))
        throw bad('Every environment needs a sha256 digest (64 hex characters); values are never sent.')
      if (Object.keys(entry).some((key) => key !== 'name' && key !== 'digest'))
        throw bad('Environment entries hold only a name and a digest.')
      environments.push({ name, digest })
    }
  }
  return { importedBy, source, engineVersion: getAppVersion(), environments }
}

interface RevisionRow {
  id: string
  collection_id: string
  seq: number
  content_hash: string
  size_bytes: number
  request_count: number
  saved_at: number
  imported_by: string
  source: string
  engine_version: string
  environments: string
  redacted_count: number
}

const toInfo = (row: RevisionRow): RevisionInfo => ({
  id: row.id,
  collectionId: row.collection_id,
  seq: row.seq,
  savedAt: row.saved_at,
  contentHash: row.content_hash,
  sizeBytes: row.size_bytes,
  requestCount: row.request_count,
  redactedCount: row.redacted_count,
  importedBy: row.imported_by,
  source: JSON.parse(row.source) as SourceInfo,
  engineVersion: row.engine_version,
  environments: JSON.parse(row.environments) as EnvironmentRef[],
})

/**
 * Records the revision for a saved record. With `collectionId` the record becomes the next revision of that logical
 * collection (which must exist in this project); without it, a new logical collection starts. A record that already
 * has a revision (a duplicate upload) is returned unchanged.
 */
export function recordRevision(projectId: string, meta: StoredCollectionMeta, provenance: Provenance, collectionId?: string): RevisionInfo {
  return metadataDatabase().transaction((tx) => {
    const existing = tx.get<RevisionRow>('SELECT * FROM revisions WHERE id = ? AND project_id = ?', meta.id, projectId)
    if (existing) return toInfo(existing)
    let logical = collectionId
    if (logical) {
      if (!tx.get('SELECT 1 AS present FROM collections WHERE id = ? AND project_id = ?', logical, projectId))
        throw new ProjectError(404, 'Collection not found')
    } else {
      logical = crypto.randomUUID()
      tx.run(
        'INSERT INTO collections (id, project_id, name, created_at, created_by, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
        logical,
        projectId,
        meta.name,
        meta.savedAt,
        provenance.importedBy,
        meta.savedAt
      )
    }
    const seq = (tx.get<{ top: number | null }>('SELECT MAX(seq) AS top FROM revisions WHERE collection_id = ?', logical)?.top ?? 0) + 1
    tx.run(
      'INSERT INTO revisions (id, collection_id, project_id, seq, content_hash, size_bytes, request_count, saved_at, imported_by, source, engine_version, environments, redacted_count) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      meta.id,
      logical,
      projectId,
      seq,
      meta.contentHash,
      meta.sizeBytes,
      meta.requestCount,
      meta.savedAt,
      provenance.importedBy,
      JSON.stringify(provenance.source),
      provenance.engineVersion,
      JSON.stringify(provenance.environments),
      meta.redactedCount ?? 0
    )
    return toInfo(tx.get<RevisionRow>('SELECT * FROM revisions WHERE id = ?', meta.id) as RevisionRow)
  })
}

export function revisionOf(projectId: string, recordId: string): RevisionInfo | null {
  const row = metadataDatabase().transaction((tx) =>
    tx.get<RevisionRow>('SELECT * FROM revisions WHERE id = ? AND project_id = ?', recordId, projectId)
  )
  return row ? toInfo(row) : null
}

/** Every revision of the logical collection the record belongs to, oldest first. */
export function revisionsOfCollection(
  projectId: string,
  recordId: string
): { name: string; collectionId: string; revisions: RevisionInfo[] } | null {
  return metadataDatabase().transaction((tx) => {
    const own = tx.get<{ collection_id: string }>(
      'SELECT collection_id FROM revisions WHERE id = ? AND project_id = ?',
      recordId,
      projectId
    )
    if (!own) return null
    const collection = tx.get<{ name: string }>(
      'SELECT name FROM collections WHERE id = ? AND project_id = ?',
      own.collection_id,
      projectId
    )
    const rows = tx.all<RevisionRow>(
      'SELECT * FROM revisions WHERE collection_id = ? AND project_id = ? ORDER BY seq',
      own.collection_id,
      projectId
    )
    return { name: collection?.name ?? '', collectionId: own.collection_id, revisions: rows.map(toInfo) }
  })
}

export type Guarded =
  { status: 'ok'; version: number } | { status: 'missing' } | { status: 'conflict'; version: number; name: string; tags: string[] }

/** The editable state of the logical collection a record belongs to, with its revision token. */
export function collectionState(
  projectId: string,
  recordId: string
): { collectionId: string; name: string; tags: string[]; version: number } | null {
  return metadataDatabase().transaction((tx) => {
    const own = tx.get<{ collection_id: string }>(
      'SELECT collection_id FROM revisions WHERE id = ? AND project_id = ?',
      recordId,
      projectId
    )
    if (!own) return null
    const row = tx.get<{ name: string; version: number }>('SELECT name, version FROM collections WHERE id = ?', own.collection_id)
    if (!row) return null
    const tags = tx.all<{ tag: string }>('SELECT tag FROM collection_tags WHERE collection_id = ? ORDER BY tag', own.collection_id)
    return { collectionId: own.collection_id, name: row.name, tags: tags.map((t) => t.tag), version: row.version }
  })
}

/**
 * Applies a change to the collection's metadata when `expected` (the token the caller last saw) still matches, and moves
 * the token on. Without `expected` the change is unconditional. Check and change are one transaction.
 */
function guarded(
  projectId: string,
  recordId: string,
  expected: number | undefined,
  apply: (tx: Tx, collectionId: string) => void
): Guarded {
  return metadataDatabase().transaction((tx) => {
    const own = tx.get<{ collection_id: string }>(
      'SELECT collection_id FROM revisions WHERE id = ? AND project_id = ?',
      recordId,
      projectId
    )
    const row = own
      ? tx.get<{ name: string; version: number }>('SELECT name, version FROM collections WHERE id = ?', own.collection_id)
      : undefined
    if (!own || !row) return { status: 'missing' }
    if (expected !== undefined && expected !== row.version) {
      const tags = tx.all<{ tag: string }>('SELECT tag FROM collection_tags WHERE collection_id = ? ORDER BY tag', own.collection_id)
      return { status: 'conflict', version: row.version, name: row.name, tags: tags.map((t) => t.tag) }
    }
    apply(tx, own.collection_id)
    tx.run('UPDATE collections SET version = version + 1, updated_at = ? WHERE id = ?', Date.now(), own.collection_id)
    return { status: 'ok', version: row.version + 1 }
  })
}

/** Renames the logical collection. Revisions, and the provenance recorded in them, are untouched. */
export function renameLogicalCollection(projectId: string, recordId: string, name: string, expected?: number): Guarded {
  return guarded(projectId, recordId, expected, (tx, collectionId) =>
    tx.run('UPDATE collections SET name = ? WHERE id = ?', name, collectionId)
  )
}

/** Forgets the revision of a deleted record; the logical collection goes with its last revision. */
export function forgetRevision(projectId: string, recordId: string): void {
  metadataDatabase().transaction((tx) => {
    const own = tx.get<{ collection_id: string }>(
      'SELECT collection_id FROM revisions WHERE id = ? AND project_id = ?',
      recordId,
      projectId
    )
    if (!own) return
    tx.run('DELETE FROM revisions WHERE id = ? AND project_id = ?', recordId, projectId)
    if (!tx.get('SELECT 1 AS present FROM revisions WHERE collection_id = ?', own.collection_id)) {
      tx.run('DELETE FROM finding_occurrences WHERE project_id = ? AND collection_id = ?', projectId, own.collection_id)
      tx.run('DELETE FROM collections WHERE id = ?', own.collection_id)
    }
  })
}

const TAG = /^[a-z0-9][a-z0-9-]{0,29}$/

/** Normalizes tags to lower case slugs; refuses anything that is not a short plain label. */
export function parseTags(input: unknown): string[] {
  if (!Array.isArray(input) || input.length > 10) throw new ProjectError(400, 'tags must be a list of at most 10 labels.')
  const tags = new Set<string>()
  for (const raw of input) {
    const tag = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
    if (!TAG.test(tag)) throw new ProjectError(400, 'A tag has 1 to 30 letters, digits or hyphens.')
    tags.add(tag)
  }
  return [...tags].sort()
}

/** Replaces the tags of the logical collection the record belongs to. */
export function setTags(projectId: string, recordId: string, tags: string[], expected?: number): Guarded {
  return guarded(projectId, recordId, expected, (tx, collectionId) => {
    tx.run('DELETE FROM collection_tags WHERE collection_id = ?', collectionId)
    for (const tag of tags) tx.run('INSERT INTO collection_tags (collection_id, tag) VALUES (?, ?)', collectionId, tag)
  })
}

/** Record ids of the project whose logical collection carries the tag. */
export function recordIdsWithTag(projectId: string, tag: string): Set<string> {
  return new Set(
    metadataDatabase()
      .transaction((tx) =>
        tx.all<{ id: string }>(
          'SELECT r.id AS id FROM revisions r JOIN collection_tags t ON t.collection_id = r.collection_id WHERE r.project_id = ? AND t.tag = ?',
          projectId,
          tag
        )
      )
      .map((row) => row.id)
  )
}

/** Record ids that have a newer revision, for a "latest revision only" view. */
export function supersededRecordIds(projectId: string): Set<string> {
  return new Set(
    metadataDatabase()
      .transaction((tx) =>
        tx.all<{ id: string }>(
          'SELECT r.id AS id FROM revisions r WHERE r.project_id = ? AND r.seq < (SELECT MAX(seq) FROM revisions WHERE collection_id = r.collection_id)',
          projectId
        )
      )
      .map((row) => row.id)
  )
}

export interface ListDecoration {
  collectionId: string
  revision: number
  revisions: number
  tags: string[]
  importedBy: string
  /** Revision token of the name and tags; send it back as If-Match when changing them. */
  version: number
}

/** Collection, revision number, revision count, tags and importer for the given record ids (those that have them). */
export function decorationFor(projectId: string, recordIds: string[]): Map<string, ListDecoration> {
  const result = new Map<string, ListDecoration>()
  if (recordIds.length === 0) return result
  metadataDatabase().transaction((tx) => {
    const marks = recordIds.map(() => '?').join(',')
    const rows = tx.all<{ id: string; collection_id: string; seq: number; imported_by: string; total: number; version: number }>(
      `SELECT r.id AS id, r.collection_id AS collection_id, r.seq AS seq, r.imported_by AS imported_by, (SELECT version FROM collections c WHERE c.id = r.collection_id) AS version,
              (SELECT COUNT(*) FROM revisions x WHERE x.collection_id = r.collection_id) AS total
       FROM revisions r WHERE r.project_id = ? AND r.id IN (${marks})`,
      projectId,
      ...recordIds
    )
    const tagRows = tx.all<{ collection_id: string; tag: string }>(
      `SELECT collection_id, tag FROM collection_tags WHERE collection_id IN (${rows.map(() => '?').join(',') || "''"}) ORDER BY tag`,
      ...rows.map((row) => row.collection_id)
    )
    for (const row of rows)
      result.set(row.id, {
        collectionId: row.collection_id,
        revision: row.seq,
        revisions: row.total,
        importedBy: row.imported_by,
        version: row.version,
        tags: tagRows.filter((tag) => tag.collection_id === row.collection_id).map((tag) => tag.tag),
      })
  })
  return result
}
