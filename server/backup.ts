import crypto from 'node:crypto'
import type { Dirent } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { getAppVersion } from './appVersion'
import { DecryptionError, decryptRecord, isEnvelope, type EncryptionKeys } from './libraryCrypto'
import { SCHEMA_VERSION } from './metadataStore'

/**
 * Backup and restore of everything PostScope keeps in its data folder, except the encryption keys.
 *
 * A backup is a folder with a `manifest.json` and three parts: `metadata/postscope.db` (a consistent snapshot taken with
 * `VACUUM INTO`, so a running server can be backed up), `library/` (the record files, byte for byte, so encrypted
 * records stay encrypted) and `audit/` (the audit trail). The manifest lists every file with its size and SHA-256, the
 * schema version and counts of what the snapshot holds, and the ids (never the material) of the keys the records were
 * sealed with. Keys are kept apart on purpose: a backup alone cannot be read, and a restore needs the same keys.
 *
 * A restore verifies the backup, checks that the configured keys can read every encrypted record, copies into a
 * temporary folder next to the target, verifies the copy again and only then moves it into place. The target must be
 * empty or new, so the active data folder is never modified by a restore that fails.
 */
export class BackupError extends Error {
  constructor(
    message: string,
    readonly problems: string[] = []
  ) {
    super(message)
    this.name = 'BackupError'
  }
}

const FORMAT = 1
const PARTS = ['metadata/', 'library/', 'audit/']
const RECORD = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.json$/i

export interface BackupCounts {
  projects: number
  collections: number
  revisions: number
  records: number
  plaintext: number
  encrypted: number
  auditFiles: number
}

export interface BackupFile {
  path: string
  size: number
  sha256: string
}

export interface BackupManifest {
  format: number
  createdAt: number
  appVersion: string
  schemaVersion: number
  counts: BackupCounts
  /** Ids of the keys the encrypted records were sealed with. Never key material. */
  keyIds: string[]
  files: BackupFile[]
  /** SHA-256 over the rest of the manifest, so a damaged or edited manifest is noticed. */
  integrity: string
}

const sha256 = (data: Buffer | string) => crypto.createHash('sha256').update(data).digest('hex')

function seal(body: Omit<BackupManifest, 'integrity'>): BackupManifest {
  return { ...body, integrity: sha256(JSON.stringify(body)) }
}

async function exists(target: string): Promise<boolean> {
  return fs.access(target).then(
    () => true,
    () => false
  )
}

async function isEmptyOrMissing(dir: string): Promise<boolean> {
  try {
    return (await fs.readdir(dir)).length === 0
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true
    throw error
  }
}

async function walk(root: string, prefix: string): Promise<string[]> {
  const found: string[] = []
  let entries: Dirent[]
  try {
    entries = await fs.readdir(root, { withFileTypes: true })
  } catch {
    return found
  }
  for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const relative = `${prefix}${entry.name}`
    if (entry.isDirectory()) found.push(...(await walk(path.join(root, entry.name), `${relative}/`)))
    else if (entry.isFile() && !entry.name.endsWith('.tmp')) found.push(relative)
  }
  return found
}

function readCounts(file: string): { schemaVersion: number; projects: number; collections: number; revisions: number; integrity: string } {
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    const schemaVersion = Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)
    const integrity = String((db.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check)
    const count = (table: string) => {
      try {
        return Number((db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n)
      } catch {
        return 0
      }
    }
    return { schemaVersion, integrity, projects: count('projects'), collections: count('collections'), revisions: count('revisions') }
  } finally {
    db.close()
  }
}

async function countRecords(
  libraryRoot: string,
  files: string[]
): Promise<{ records: number; plaintext: number; encrypted: number; keyIds: string[] }> {
  const result = { records: 0, plaintext: 0, encrypted: 0, keyIds: new Set<string>() }
  for (const relative of files) {
    if (!relative.startsWith('projects/') || !RECORD.test(path.posix.basename(relative))) continue
    result.records += 1
    try {
      const parsed = JSON.parse(await fs.readFile(path.join(libraryRoot, ...relative.split('/')), 'utf8')) as unknown
      if (isEnvelope(parsed)) {
        result.encrypted += 1
        result.keyIds.add(parsed.kid)
      } else result.plaintext += 1
    } catch {
      result.plaintext += 1
    }
  }
  return { records: result.records, plaintext: result.plaintext, encrypted: result.encrypted, keyIds: [...result.keyIds].sort() }
}

export interface BackupOptions {
  dataDir: string
  /** The backup folder to create; it must be new or empty. */
  outDir: string
  now?: () => number
}

/** Writes a backup of the data folder. Returns its manifest. */
export async function createBackup({ dataDir, outDir, now = Date.now }: BackupOptions): Promise<BackupManifest> {
  if (!(await isEmptyOrMissing(outDir))) throw new BackupError(`${outDir} is not empty. Choose a new folder for the backup.`)
  const database = path.join(dataDir, 'team', 'postscope.db')
  const libraryRoot = path.join(dataDir, 'library')
  const auditRoot = path.join(dataDir, 'audit')
  const hasDatabase = await exists(database)
  const libraryFiles = (await walk(libraryRoot, '')).filter((name) => !name.startsWith('migration.json'))
  const auditFiles = await walk(auditRoot, '')
  if (!hasDatabase && libraryFiles.length === 0 && auditFiles.length === 0)
    throw new BackupError(`${dataDir} holds nothing to back up (no metadata database, library or audit trail).`)

  const staging = `${outDir}.partial-${crypto.randomBytes(4).toString('hex')}`
  await fs.mkdir(staging, { recursive: true, mode: 0o700 })
  try {
    const files: BackupFile[] = []
    const keep = async (relative: string, source: string) => {
      const target = path.join(staging, ...relative.split('/'))
      await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 })
      await fs.copyFile(source, target)
      const data = await fs.readFile(target)
      files.push({ path: relative, size: data.length, sha256: sha256(data) })
    }

    let counts = { schemaVersion: 0, projects: 0, collections: 0, revisions: 0 }
    if (hasDatabase) {
      const snapshot = path.join(staging, 'metadata', 'postscope.db')
      await fs.mkdir(path.dirname(snapshot), { recursive: true, mode: 0o700 })
      const db = new DatabaseSync(database, { readOnly: true })
      try {
        db.exec(`VACUUM INTO '${snapshot.replace(/'/g, "''")}'`)
      } finally {
        db.close()
      }
      const data = await fs.readFile(snapshot)
      files.push({ path: 'metadata/postscope.db', size: data.length, sha256: sha256(data) })
      counts = readCounts(snapshot)
    }
    for (const name of libraryFiles) await keep(`library/${name}`, path.join(libraryRoot, ...name.split('/')))
    for (const name of auditFiles) await keep(`audit/${name}`, path.join(auditRoot, ...name.split('/')))

    const records = await countRecords(libraryRoot, libraryFiles)
    const manifest = seal({
      format: FORMAT,
      createdAt: now(),
      appVersion: getAppVersion(),
      schemaVersion: counts.schemaVersion,
      counts: {
        projects: counts.projects,
        collections: counts.collections,
        revisions: counts.revisions,
        records: records.records,
        plaintext: records.plaintext,
        encrypted: records.encrypted,
        auditFiles: auditFiles.length,
      },
      keyIds: records.keyIds,
      files: files.sort((a, b) => (a.path < b.path ? -1 : 1)),
    })
    await fs.writeFile(path.join(staging, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 })
    await fs.rm(outDir, { recursive: true, force: true })
    await fs.rename(staging, outDir)
    return manifest
  } catch (error) {
    await fs.rm(staging, { recursive: true, force: true })
    throw error
  }
}

export interface VerifyReport {
  ok: boolean
  manifest: BackupManifest | null
  problems: string[]
}

const safePath = (name: string) =>
  typeof name === 'string' &&
  PARTS.some((part) => name.startsWith(part)) &&
  !name.includes('\\') &&
  name.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..')

/** Reads and checks the manifest of a backup folder. */
async function readManifest(dir: string): Promise<{ manifest: BackupManifest | null; problems: string[] }> {
  let text: string
  try {
    text = await fs.readFile(path.join(dir, 'manifest.json'), 'utf8')
  } catch {
    return { manifest: null, problems: ['manifest.json is missing, so this is not a PostScope backup.'] }
  }
  let parsed: BackupManifest
  try {
    parsed = JSON.parse(text) as BackupManifest
  } catch {
    return { manifest: null, problems: ['manifest.json is not valid JSON.'] }
  }
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    parsed.format !== FORMAT ||
    !Array.isArray(parsed.files) ||
    typeof parsed.integrity !== 'string'
  )
    return { manifest: null, problems: [`manifest.json is not a format ${FORMAT} manifest.`] }
  const { integrity, ...body } = parsed
  if (sha256(JSON.stringify(body)) !== integrity)
    return { manifest: null, problems: ['manifest.json fails its integrity check (it was edited or damaged).'] }
  const unsafe = parsed.files.filter((file) => !safePath(file.path))
  if (unsafe.length) return { manifest: null, problems: [`manifest.json lists paths outside the backup: ${unsafe[0].path}`] }
  return { manifest: parsed, problems: [] }
}

/**
 * Checks a backup without changing anything: manifest integrity, every file's size and hash, no extra files, the
 * snapshot's own integrity check, a schema version this PostScope can open, and that the counts match the snapshot.
 */
export async function verifyBackup(dir: string): Promise<VerifyReport> {
  const { manifest, problems } = await readManifest(dir)
  if (!manifest) return { ok: false, manifest: null, problems }

  const listed = new Set(manifest.files.map((file) => file.path))
  for (const file of manifest.files) {
    let data: Buffer
    try {
      data = await fs.readFile(path.join(dir, ...file.path.split('/')))
    } catch {
      problems.push(`${file.path} is missing.`)
      continue
    }
    if (data.length !== file.size) problems.push(`${file.path} has a different size than recorded.`)
    else if (sha256(data) !== file.sha256) problems.push(`${file.path} does not match its recorded hash.`)
  }
  for (const part of ['metadata', 'library', 'audit'])
    for (const name of await walk(path.join(dir, part), `${part}/`))
      if (!listed.has(name)) problems.push(`${name} is in the backup folder but not in the manifest.`)

  if (manifest.schemaVersion > SCHEMA_VERSION)
    problems.push(`The metadata has schema version ${manifest.schemaVersion}, newer than this PostScope supports (${SCHEMA_VERSION}).`)
  const snapshot = path.join(dir, 'metadata', 'postscope.db')
  if (listed.has('metadata/postscope.db') && !problems.some((problem) => problem.startsWith('metadata/'))) {
    try {
      const counts = readCounts(snapshot)
      if (counts.integrity !== 'ok') problems.push(`The metadata snapshot failed its integrity check: ${counts.integrity}`)
      if (counts.schemaVersion !== manifest.schemaVersion) problems.push('The metadata schema version differs from the manifest.')
      for (const key of ['projects', 'collections', 'revisions'] as const)
        if (counts[key] !== manifest.counts[key])
          problems.push(`The snapshot holds ${counts[key]} ${key}, the manifest says ${manifest.counts[key]}.`)
    } catch (error) {
      problems.push(`The metadata snapshot cannot be opened: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  const recordFiles = manifest.files.filter(
    (file) => file.path.startsWith('library/projects/') && RECORD.test(path.posix.basename(file.path))
  )
  if (recordFiles.length !== manifest.counts.records)
    problems.push(`The backup holds ${recordFiles.length} records, the manifest says ${manifest.counts.records}.`)
  return { ok: problems.length === 0, manifest, problems }
}

/** Confirms the keys can read every encrypted record of the backup (a wrong or missing key is named, never printed). */
async function checkKeys(dir: string, manifest: BackupManifest, keys: EncryptionKeys | null): Promise<string[]> {
  if (manifest.counts.encrypted === 0) return []
  if (!keys) return [`The backup holds ${manifest.counts.encrypted} encrypted records but no library encryption key is configured.`]
  const configured = new Set([keys.current.id, ...keys.previous.map((key) => key.id)])
  const missing = manifest.keyIds.filter((id) => !configured.has(id))
  if (missing.length)
    return [`The records were sealed with key ${missing.join(', ')}, which is not configured. Restore with the original key.`]
  const problems: string[] = []
  for (const file of manifest.files) {
    if (!file.path.startsWith('library/projects/') || !RECORD.test(path.posix.basename(file.path))) continue
    try {
      const parsed = JSON.parse(await fs.readFile(path.join(dir, ...file.path.split('/')), 'utf8')) as unknown
      if (!isEnvelope(parsed)) continue
      decryptRecord(parsed, path.posix.basename(file.path, '.json'), keys)
    } catch (error) {
      problems.push(`${file.path} cannot be decrypted: ${error instanceof DecryptionError ? error.message : 'unreadable'}`)
      if (problems.length >= 5) break
    }
  }
  return problems
}

export interface RestoreOptions {
  backupDir: string
  /** The data folder to create. It must be new or empty: a restore never overwrites an existing store. */
  targetDir: string
  keys?: EncryptionKeys | null
  dryRun?: boolean
}

export interface RestoreReport {
  dryRun: boolean
  counts: BackupCounts
  schemaVersion: number
  /** The restored metadata is older than this PostScope and is upgraded the first time the server opens it. */
  needsMigration: boolean
  files: number
}

function target(relative: string): string {
  if (relative === 'metadata/postscope.db') return 'team/postscope.db'
  return relative
}

/** Restores a verified backup into a new data folder. Nothing is written unless every check passes. */
export async function restoreBackup({ backupDir, targetDir, keys = null, dryRun = false }: RestoreOptions): Promise<RestoreReport> {
  const verified = await verifyBackup(backupDir)
  if (!verified.ok || !verified.manifest) throw new BackupError('The backup failed verification. Nothing was restored.', verified.problems)
  const manifest = verified.manifest
  const keyProblems = await checkKeys(backupDir, manifest, keys)
  if (keyProblems.length) throw new BackupError('The library encryption keys do not match this backup. Nothing was restored.', keyProblems)
  if (!(await isEmptyOrMissing(targetDir)))
    throw new BackupError(`${targetDir} is not empty. Restore into a new folder, then switch DATA_DIR to it once you have checked it.`)
  const report: RestoreReport = {
    dryRun,
    counts: manifest.counts,
    schemaVersion: manifest.schemaVersion,
    needsMigration: manifest.schemaVersion < SCHEMA_VERSION,
    files: manifest.files.length,
  }
  if (dryRun) return report

  const staging = `${targetDir}.restoring-${crypto.randomBytes(4).toString('hex')}`
  await fs.mkdir(staging, { recursive: true, mode: 0o700 })
  try {
    for (const file of manifest.files) {
      const destination = path.join(staging, ...target(file.path).split('/'))
      await fs.mkdir(path.dirname(destination), { recursive: true, mode: 0o700 })
      await fs.copyFile(path.join(backupDir, ...file.path.split('/')), destination)
      if (sha256(await fs.readFile(destination)) !== file.sha256) throw new BackupError(`${file.path} changed while it was copied.`)
    }
    const database = path.join(staging, 'team', 'postscope.db')
    if (await exists(database)) {
      const counts = readCounts(database)
      if (counts.integrity !== 'ok' || counts.projects !== manifest.counts.projects || counts.revisions !== manifest.counts.revisions)
        throw new BackupError('The restored metadata does not match the manifest.')
    }
    await fs.rm(targetDir, { recursive: true, force: true })
    await fs.mkdir(path.dirname(targetDir), { recursive: true })
    await fs.rename(staging, targetDir)
    return report
  } catch (error) {
    await fs.rm(staging, { recursive: true, force: true })
    throw error
  }
}
