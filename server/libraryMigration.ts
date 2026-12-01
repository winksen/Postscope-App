import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { getDataDir, getLibraryDir } from './runtimeConfig'
import { isEnvelope } from './libraryCrypto'
import { getCollection, resetLibraryCache, withLibraryScope } from './libraryStore'
import { ensureProject, setMembership } from './projectStore'

/**
 * Moves the records of a library that predates projects into one default project, without touching the originals
 * until the copy is verified.
 *
 * Plan: inventory the library folder, back it up with a manifest of hashes, copy each record byte for byte into the
 * project's folder (so ids, encryption and metadata stay exactly as they were), verify every copy by hash and, when the
 * encryption keys are available, by reading it back through the library, and only then mark the migration complete.
 * A journal records the progress, so an interrupted run resumes where it stopped and never creates a second copy.
 * Originals are moved aside only with `finalize`, after a complete and verified migration.
 */
const ID_FILE = /^([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.json$/i

export interface LegacyMigrationOptions {
  dryRun?: boolean
  /** Subject (email) that becomes administrator of the new project. Required for a real run. */
  owner?: string
  projectName?: string
  finalize?: boolean
  now?: () => number
  /** Test hook: throw after this many records were copied, to exercise resuming. */
  stopAfter?: number
}

export interface LegacyMigrationReport {
  dryRun: boolean
  project: { id: string; name: string } | null
  inventory: { records: number; plaintext: number; encrypted: number; unreadable: string[] }
  alreadyMigrated: number
  copied: number
  verified: number
  contentChecked: number
  conflicts: string[]
  failed: { id: string; reason: string }[]
  backupDir: string | null
  complete: boolean
  finalized: boolean
}

interface Journal {
  project: { id: string; name: string }
  backupDir: string
  startedAt: number
  state: 'copying' | 'complete'
  done: string[]
}

const sha256 = (data: Buffer) => crypto.createHash('sha256').update(data).digest('hex')
const journalFile = () => path.join(getLibraryDir(), 'migration.json')

async function listLegacy(dir: string): Promise<{ id: string; file: string }[]> {
  let names: string[] = []
  try {
    names = await fs.readdir(dir)
  } catch {
    return []
  }
  return names
    .map((name) => ({ name, match: ID_FILE.exec(name) }))
    .filter((entry): entry is { name: string; match: RegExpExecArray } => entry.match !== null)
    .map(({ name, match }) => ({ id: match[1].toLowerCase(), file: path.join(dir, name) }))
    .sort((a, b) => a.id.localeCompare(b.id))
}

async function writeAtomic(file: string, data: Buffer | string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
  await fs.writeFile(tmp, data, { mode: 0o600 })
  await fs.rename(tmp, file)
}

async function readJournal(): Promise<Journal | null> {
  try {
    return JSON.parse(await fs.readFile(journalFile(), 'utf8')) as Journal
  } catch {
    return null
  }
}

export async function migrateLegacyLibrary(options: LegacyMigrationOptions = {}): Promise<LegacyMigrationReport> {
  const now = options.now ?? Date.now
  const root = getLibraryDir()
  const report: LegacyMigrationReport = {
    dryRun: !!options.dryRun,
    project: null,
    inventory: { records: 0, plaintext: 0, encrypted: 0, unreadable: [] },
    alreadyMigrated: 0,
    copied: 0,
    verified: 0,
    contentChecked: 0,
    conflicts: [],
    failed: [],
    backupDir: null,
    complete: false,
    finalized: false,
  }

  const journal = await readJournal()
  const sources = await listLegacy(root)
  const readable: { id: string; file: string; data: Buffer }[] = []
  for (const source of sources) {
    report.inventory.records += 1
    const data = await fs.readFile(source.file)
    try {
      const parsed = JSON.parse(data.toString('utf8')) as unknown
      if (isEnvelope(parsed)) report.inventory.encrypted += 1
      else if (parsed && typeof parsed === 'object' && typeof (parsed as { rawJson?: unknown }).rawJson === 'string')
        report.inventory.plaintext += 1
      else throw new Error('not a library record')
      readable.push({ ...source, data })
    } catch {
      report.inventory.unreadable.push(source.id)
    }
  }
  if (journal) report.project = journal.project

  if (options.dryRun) {
    report.alreadyMigrated = journal ? readable.filter((record) => journal.done.includes(record.id)).length : 0
    return report
  }
  if (!journal && sources.length === 0) return { ...report, complete: true }
  if (report.inventory.unreadable.length > 0) {
    report.failed = report.inventory.unreadable.map((id) => ({
      id,
      reason: 'The file is not a readable library record. Fix or move it, then run again.',
    }))
    return report
  }
  const owner = options.owner?.trim().toLowerCase()
  if (!owner) throw new Error('Name the administrator of the new project with --owner <email>.')

  // Project and ownership.
  const { project } = await ensureProject(options.projectName ?? journal?.project.name ?? 'Default project', 'migration')
  await setMembership(project.id, { type: 'user', subject: owner }, 'admin', 'migration')
  report.project = { id: project.id, name: project.name }

  // Backup with a manifest, once per migration.
  let state: Journal
  if (journal && journal.project.id === project.id) state = journal
  else {
    const stamp = new Date(now()).toISOString().replace(/[:.]/g, '-')
    const backupDir = path.join(getDataDir(), 'library-backup', stamp)
    const manifest: { id: string; sha256: string; bytes: number }[] = []
    for (const record of readable) {
      await writeAtomic(path.join(backupDir, `${record.id}.json`), record.data)
      manifest.push({ id: record.id, sha256: sha256(record.data), bytes: record.data.length })
    }
    await writeAtomic(path.join(backupDir, 'manifest.json'), JSON.stringify({ createdAt: now(), source: root, files: manifest }, null, 2))
    state = { project: report.project, backupDir, startedAt: now(), state: 'copying', done: [] }
    await writeAtomic(journalFile(), JSON.stringify(state, null, 2))
  }
  report.backupDir = state.backupDir

  // Copy, one record at a time, byte for byte.
  const target = path.join(root, 'projects', project.id)
  let copiedThisRun = 0
  for (const record of readable) {
    const destination = path.join(target, `${record.id}.json`)
    let existing: Buffer | null = null
    try {
      existing = await fs.readFile(destination)
    } catch {
      existing = null
    }
    if (existing) {
      if (sha256(existing) === sha256(record.data)) {
        report.alreadyMigrated += 1
        if (!state.done.includes(record.id)) state.done.push(record.id)
        continue
      }
      report.conflicts.push(record.id)
      continue
    }
    await writeAtomic(destination, record.data)
    state.done.push(record.id)
    report.copied += 1
    copiedThisRun += 1
    await writeAtomic(journalFile(), JSON.stringify(state, null, 2))
    if (options.stopAfter !== undefined && copiedThisRun >= options.stopAfter) throw new Error('Migration interrupted (test hook).')
  }
  if (report.conflicts.length > 0) return report

  // Verify: every copy equals its source by hash, and reads back through the library when the keys allow it.
  resetLibraryCache()
  for (const record of readable) {
    const copy = await fs.readFile(path.join(target, `${record.id}.json`))
    if (sha256(copy) !== sha256(record.data)) {
      report.failed.push({ id: record.id, reason: 'The copy differs from the original.' })
      continue
    }
    report.verified += 1
    try {
      const original = await withLibraryScope(null, () => getCollection(record.id))
      const migrated = await withLibraryScope(project.id, () => getCollection(record.id))
      if (original && migrated) {
        if (original.rawJson !== migrated.rawJson || original.name !== migrated.name)
          report.failed.push({ id: record.id, reason: 'The migrated content differs.' })
        else report.contentChecked += 1
      }
    } catch {
      /* encrypted without a usable key: the byte comparison above is the check */
    }
  }
  if (report.failed.length > 0 || report.verified !== readable.length) return report

  state.state = 'complete'
  await writeAtomic(journalFile(), JSON.stringify(state, null, 2))
  report.complete = true

  if (options.finalize) {
    const aside = path.join(root, 'legacy-migrated')
    await fs.mkdir(aside, { recursive: true, mode: 0o700 })
    for (const record of readable) await fs.rename(record.file, path.join(aside, path.basename(record.file)))
    resetLibraryCache()
    report.finalized = true
  }
  return report
}
