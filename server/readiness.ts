import fs from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { log } from './logger'
import { decryptRecord, encryptRecord } from './libraryCrypto'
import { SCHEMA_VERSION } from './metadataStore'
import {
  getAuditLogDir,
  getDataDir,
  getLibraryDir,
  getLibraryEncryption,
  getStorageMinFreeBytes,
  isLibraryAuditLogEnabled,
} from './runtimeConfig'
import { isUploadAllowed } from './loggingConfig'

/**
 * Readiness: can this process do its job right now? Liveness (`/api/health`) only says the process answers and does no
 * I/O. Readiness (`/api/ready`) checks the things a team deployment depends on, so an orchestrator can stop sending
 * traffic to an instance with a bad key or a full or read-only volume without restarting it.
 *
 * Every check is bounded by a timeout, the whole answer is cached for a moment (one probe at a time, however many
 * callers), and the public result carries check names and short reason codes only: no paths, key ids or settings.
 */
export type CheckName = 'schema' | 'encryption' | 'storage' | 'capacity' | 'audit'
export interface CheckResult {
  status: 'ok' | 'fail' | 'skipped'
  /** Short code for operators: key_invalid, key_failed, read_only, low_space, schema_newer, schema_unreadable, timeout. */
  reason?: string
}
export interface ReadinessReport {
  ready: boolean
  checks: Record<CheckName, CheckResult>
}

export const CHECK_TIMEOUT_MS = 2000
const CACHE_MS = 2000
const ok: CheckResult = { status: 'ok' }
const skipped: CheckResult = { status: 'skipped' }
const fail = (reason: string): CheckResult => ({ status: 'fail', reason })

async function exists(target: string): Promise<boolean> {
  return fs.access(target).then(
    () => true,
    () => false
  )
}

/** The nearest folder that exists, so capacity can be read before the first save creates the data folder. */
async function existingAncestor(target: string): Promise<string> {
  let current = target
  while (!(await exists(current))) {
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
  return current
}

async function probeWritable(dir: string): Promise<boolean> {
  try {
    await fs.mkdir(dir, { recursive: true, mode: 0o700 })
    const probe = path.join(dir, `.ready-${process.pid}.tmp`)
    await fs.writeFile(probe, 'ok', { mode: 0o600 })
    await fs.rm(probe, { force: true })
    return true
  } catch {
    return false
  }
}

/** Free bytes on the volume that holds the data folder, or null when the platform cannot say. */
export async function freeBytes(): Promise<number | null> {
  try {
    const stats = await fs.statfs(await existingAncestor(getDataDir()))
    return Number(stats.bavail) * Number(stats.bsize)
  } catch {
    return null
  }
}

const CHECKS: Record<CheckName, () => Promise<CheckResult>> = {
  async schema() {
    const file = path.join(getDataDir(), 'team', 'postscope.db')
    if (!(await exists(file))) return skipped
    let db: DatabaseSync | null = null
    try {
      db = new DatabaseSync(file, { readOnly: true })
      const version = Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)
      db.prepare('SELECT 1 AS ready').get()
      return version > SCHEMA_VERSION ? fail('schema_newer') : ok
    } catch {
      return fail('schema_unreadable')
    } finally {
      db?.close()
    }
  },
  async encryption() {
    const state = getLibraryEncryption()
    if (!state.enabled) return skipped
    if ('error' in state) return fail('key_invalid')
    try {
      const sealed = encryptRecord('ready', 'ready-check', state.keys.current)
      return decryptRecord(sealed, 'ready-check', state.keys) === 'ready' ? ok : fail('key_failed')
    } catch {
      return fail('key_failed')
    }
  },
  async storage() {
    if (!isUploadAllowed()) return skipped
    return (await probeWritable(getLibraryDir())) ? ok : fail('read_only')
  },
  async capacity() {
    if (!isUploadAllowed()) return skipped
    const free = await freeBytes()
    if (free === null) return skipped
    return free < getStorageMinFreeBytes() ? fail('low_space') : ok
  },
  async audit() {
    if (!isUploadAllowed() || !isLibraryAuditLogEnabled()) return skipped
    return (await probeWritable(getAuditLogDir())) ? ok : fail('read_only')
  },
}

async function bounded(check: () => Promise<CheckResult>, timeoutMs: number): Promise<CheckResult> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      check(),
      new Promise<CheckResult>((resolve) => {
        timer = setTimeout(() => resolve(fail('timeout')), timeoutMs)
        timer.unref()
      }),
    ])
  } catch {
    return fail('error')
  } finally {
    clearTimeout(timer)
  }
}

export interface ReadinessOptions {
  timeoutMs?: number
  /** Test hook: replace single checks. */
  checks?: Partial<Record<CheckName, () => Promise<CheckResult>>>
  /** Bypass the short cache. */
  fresh?: boolean
}

let cached: { at: number; report: ReadinessReport } | null = null
let inflight: Promise<ReadinessReport> | null = null
let lastReady: boolean | null = null

export function resetReadinessCache(): void {
  cached = null
  inflight = null
  lastReady = null
}

async function evaluate(options: ReadinessOptions): Promise<ReadinessReport> {
  const timeoutMs = options.timeoutMs ?? CHECK_TIMEOUT_MS
  const names = Object.keys(CHECKS) as CheckName[]
  const results = await Promise.all(names.map((name) => bounded(options.checks?.[name] ?? CHECKS[name], timeoutMs)))
  const checks = Object.fromEntries(names.map((name, index) => [name, results[index]])) as Record<CheckName, CheckResult>
  const report: ReadinessReport = { ready: results.every((result) => result.status !== 'fail'), checks }
  if (report.ready !== lastReady) {
    // Log the change once, with the reason codes only, instead of once per probe.
    if (!report.ready)
      log.warn('Not ready', {
        failing: names.filter((name) => checks[name].status === 'fail').map((name) => `${name}:${checks[name].reason}`),
      })
    else if (lastReady === false) log.info('Ready again')
    lastReady = report.ready
  }
  return report
}

/** Runs the readiness checks (cached for a moment; concurrent callers share one run). */
export async function readiness(options: ReadinessOptions = {}): Promise<ReadinessReport> {
  if (!options.fresh && cached && Date.now() - cached.at < CACHE_MS) return cached.report
  if (!options.fresh && inflight) return inflight
  const run = evaluate(options)
    .then((report) => {
      if (!options.fresh) cached = { at: Date.now(), report }
      return report
    })
    .finally(() => {
      if (inflight === run) inflight = null
    })
  if (!options.fresh) inflight = run
  return run
}
