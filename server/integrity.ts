import fs from 'node:fs/promises'
import path from 'node:path'
import { decryptRecord, isEnvelope, type EncryptionKeys } from './libraryCrypto'
import { metadataDatabase } from './projectStore'

/**
 * Checks that the metadata and the record files agree. Nothing is changed unless `quarantine` is asked for, and even then
 * a damaged file is only moved to `library/quarantine/`, never removed. Rows that point at a missing file are reported
 * and left alone: they are the only trace of what was lost.
 */
export interface IntegrityFinding {
  kind: 'corrupt-record' | 'key-unavailable' | 'missing-record' | 'orphan-record' | 'database'
  /** Project id, or null for the library without projects. */
  project: string | null
  id: string
  detail: string
}

export interface IntegrityReport {
  checked: number
  findings: IntegrityFinding[]
  quarantined: string[]
}

const RECORD = /^([0-9a-f-]{8,64})\.json$/i

async function list(dir: string): Promise<string[]> {
  try {
    return await fs.readdir(dir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

/** Why a record cannot be read, or null when it can. A missing or wrong key is not damage and is told apart. */
async function problemWith(file: string, id: string, keys: EncryptionKeys | null): Promise<IntegrityFinding['kind'] | null> {
  let value: unknown
  try {
    value = JSON.parse(await fs.readFile(file, 'utf8'))
  } catch {
    return 'corrupt-record'
  }
  if (!isEnvelope(value)) return value && typeof (value as { rawJson?: unknown }).rawJson === 'string' ? null : 'corrupt-record'
  const known = keys && [keys.current, ...keys.previous].some((key) => key.id === value.kid)
  if (!known) return 'key-unavailable'
  try {
    decryptRecord(value, id, keys)
    return null
  } catch {
    return 'corrupt-record'
  }
}

export async function checkIntegrity(
  libraryDir: string,
  keys: EncryptionKeys | null,
  { quarantine = false } = {}
): Promise<IntegrityReport> {
  const report: IntegrityReport = { checked: 0, findings: [], quarantined: [] }
  const rows = metadataDatabase().transaction((tx) => ({
    check: tx.all<{ integrity_check: string }>('PRAGMA integrity_check').map((row) => row.integrity_check),
    revisions: tx.all<{ id: string; project_id: string }>('SELECT id, project_id FROM revisions'),
  }))
  for (const message of rows.check)
    if (message !== 'ok') report.findings.push({ kind: 'database', project: null, id: 'postscope.db', detail: message })

  const projects = new Set([...(await list(path.join(libraryDir, 'projects'))), ...rows.revisions.map((row) => row.project_id)])
  for (const project of [null, ...[...projects].sort()]) {
    const dir = project ? path.join(libraryDir, 'projects', project) : libraryDir
    const expected = new Set(rows.revisions.filter((row) => row.project_id === project).map((row) => row.id.toLowerCase()))
    for (const name of (await list(dir)).sort()) {
      const id = RECORD.exec(name)?.[1]?.toLowerCase()
      if (!id) continue
      report.checked += 1
      const present = expected.delete(id)
      const kind = await problemWith(path.join(dir, name), id, keys)
      if (kind) {
        report.findings.push({
          kind,
          project,
          id,
          detail: kind === 'key-unavailable' ? 'sealed with a key that is not configured' : 'the record cannot be read',
        })
        if (kind === 'corrupt-record' && quarantine) {
          const target = path.join(libraryDir, 'quarantine', project ?? 'library')
          await fs.mkdir(target, { recursive: true, mode: 0o700 })
          await fs.rename(path.join(dir, name), path.join(target, name))
          report.quarantined.push(id)
        }
      } else if (project && !present)
        report.findings.push({ kind: 'orphan-record', project, id, detail: 'no version refers to this record' })
    }
    for (const id of expected)
      report.findings.push({ kind: 'missing-record', project, id, detail: 'a version refers to a record that is not there' })
  }
  return report
}
