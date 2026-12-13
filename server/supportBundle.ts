/**
 * A diagnostic bundle an operator can read before sharing: versions, settings without identifiers, readiness, record
 * counts, gauges and, from a log file the operator names, only codes and fixed server messages. Collections, names,
 * addresses, paths and keys are never read into it.
 */
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { redactSecretsInText } from '../src/lib/secretPatterns'
import { getAppVersion } from './appVersion'
import { inspectDeployment } from './doctor'
import { libraryStatus } from './libraryMaintenance'
import { SCHEMA_VERSION } from './metadataStore'
import { renderMetrics } from './metrics'
import { readiness } from './readiness'
import { getDataDir, getLibraryDir } from './runtimeConfig'

export const BUNDLE_FILES = ['versions.json', 'config.json', 'readiness.json', 'storage.json', 'metrics.txt', 'errors.json'] as const
export type BundleFile = (typeof BUNDLE_FILES)[number]

/** Settings whose value names a network, a domain, a header or a folder: only how many there are is shared. */
const COUNTED = ['trustedProxyPeers', 'allowedOrigins', 'trustedUserHeader', 'dataDir']
/** Messages the server writes itself, word for word. Any other message may quote data and is left out. */
const KNOWN_MESSAGES = new Set([
  'request',
  'request refused',
  'Request failed',
  'Unhandled API error',
  'Unhandled promise rejection',
  'Uncaught exception; exiting',
  'Maintenance task failed',
  'Integration delivery pass failed',
  'Could not write the library audit log',
  'OIDC route failed',
  'OIDC sign-in rejected',
  'Not ready',
  'Ready again',
])
const MAX_LOG_LINES = 200
const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`

/** Only JSON log lines (`LOG_FORMAT=json`) are understood, and only these fields of them. */
export function logSummary(text: string) {
  const entries: Record<string, unknown>[] = []
  let skipped = 0
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    let row: Record<string, unknown>
    try {
      row = JSON.parse(line) as Record<string, unknown>
    } catch {
      skipped += 1
      continue
    }
    if ((row.level !== 'warn' && row.level !== 'error' && row.message !== 'request refused') || !KNOWN_MESSAGES.has(String(row.message))) {
      skipped += 1
      continue
    }
    const entry: Record<string, unknown> = { level: row.level, message: row.message }
    if (typeof row.time === 'string' && /^[\dT:.Z-]{20,30}$/.test(row.time)) entry.time = row.time
    if (typeof row.status === 'number') entry.status = row.status
    for (const key of ['requestId', 'jobId'] as const)
      if (typeof row[key] === 'string' && /^[0-9a-f-]{36}$/.test(row[key])) entry[key] = row[key]
    entries.push(entry)
  }
  return { entries: entries.slice(-MAX_LOG_LINES), linesLeftOut: skipped + Math.max(0, entries.length - MAX_LOG_LINES) }
}

function schemaVersion(): number | null {
  const file = path.join(getDataDir(), 'team', 'postscope.db')
  if (!fs.existsSync(file)) return null
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    return Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)
  } finally {
    db.close()
  }
}

const CONTENT: Record<BundleFile, (logText: string | null) => Promise<string> | string> = {
  'versions.json': () =>
    json({ app: getAppVersion(), node: process.version, platform: `${process.platform} ${process.arch}`, schema: SCHEMA_VERSION }),
  'config.json': () => {
    const report = inspectDeployment()
    const settings = Object.fromEntries(
      Object.entries(report.settings).map(([key, value]) => [
        key,
        COUNTED.includes(key) ? (Array.isArray(value) ? `${value.length} configured` : value === 'not set' ? value : 'set') : value,
      ])
    )
    // Codes only: a message can repeat a value.
    return json({ deployment: report.deployment, settings, issues: report.issues.map(({ level, code }) => ({ level, code })) })
  },
  'readiness.json': async () => json(await readiness({ fresh: true })),
  'storage.json': async () => {
    const status = await libraryStatus(getLibraryDir())
    return json({
      databaseSchema: schemaVersion(),
      records: status.records,
      plaintext: status.plaintext,
      encrypted: status.encrypted,
      unreadable: status.unreadable.length,
    })
  },
  'metrics.txt': () => renderMetrics(),
  'errors.json': (logText) => json(logText === null ? { note: 'no log file was given' } : logSummary(logText)),
}

export async function buildSupportBundle(options: { exclude?: readonly string[]; logFile?: string } = {}) {
  const exclude = options.exclude ?? []
  const unknown = exclude.filter((name) => !BUNDLE_FILES.includes(name as BundleFile))
  if (unknown.length) throw new Error(`unknown bundle file: ${unknown.join(', ')} (one of ${BUNDLE_FILES.join(', ')})`)
  const logText = options.logFile ? fs.readFileSync(options.logFile, 'utf8') : null
  const files: { name: BundleFile; content: string }[] = []
  for (const name of BUNDLE_FILES) {
    if (exclude.includes(name)) continue
    let content: string
    try {
      content = await CONTENT[name](logText)
    } catch {
      content = json({ unavailable: true })
    }
    files.push({ name, content: redactSecretsInText(content, () => '[redacted]') })
  }
  return files
}
