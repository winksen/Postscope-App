import { containsSecretPattern } from './secretPatterns'
import { isRuleId } from './rules'

/**
 * The document a CI job sends to report a scan. It is deliberately smaller than the full report: it holds identifiers,
 * counts, digests and finding coordinates, and no evidence, no value and no collection content. The validator is strict:
 * an unknown field, a field that could carry a credential, an unsupported version or an out of range value rejects the
 * whole document, and nothing is stored from a rejected document.
 */
export const INGEST_SCHEMA = 'postscope-scan-ingest'
export const INGEST_VERSION = 1
export const MAX_INGEST_BYTES = 1_000_000
export const MAX_INGEST_FINDINGS = 5000

export interface IngestFinding {
  ruleId: string
  severity: 'critical' | 'warning' | 'info'
  /** Occurrence fingerprint (64 hex characters), the same value the CLI report carries. */
  fingerprint: string
  requestId?: string
  location?: string
}

export interface ScanIngest {
  schema: typeof INGEST_SCHEMA
  version: typeof INGEST_VERSION
  /** The project the sender believes it is reporting to. The server checks it against the token. */
  project?: string
  run: { origin: 'ci'; repository?: string; ref?: string; commit?: string; workflow?: string; runId?: string; startedAt?: string }
  collection: { name: string; sha256: string; bytes: number; requests: number }
  engine: { version: string; rulesetDigest: string }
  policy: { digest: string; mode: 'open' | 'governed' }
  score: { total: number; security: number; hygiene: number }
  analysis: 'complete' | 'partial'
  findings: IngestFinding[]
}

export type IngestResult = { ok: true; scan: ScanIngest } | { ok: false; problems: string[] }

/** Field names that can carry a credential or content. They are refused wherever they appear, not only where the schema is strict. */
const FORBIDDEN_KEY =
  /^(evidence|preview|value|values|password|passwd|secret|token|apikey|api_key|authorization|auth|cookie|credentials?|rawjson|raw|body|headers?|content|source|sourcetext|environment|variables?)$/i
const UNSAFE_KEY = new Set(['__proto__', 'constructor', 'prototype'])
const SEVERITIES = ['critical', 'warning', 'info']
const HEX64 = /^[0-9a-f]{64}$/
const HEX_DIGEST = /^[0-9a-f]{16,64}$/
const PROJECT = /^prj_[0-9a-f]{16}$/
const COMMIT = /^[0-9a-f]{40}$/
function hasUnsafeCharacter(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f || code === 0x3c || code === 0x3e || code === 0x26 || code === 0x22 || code === 0x27) return true
  }
  return false
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

class Problems {
  readonly list: string[] = []
  add(message: string): void {
    if (this.list.length < 20) this.list.push(message)
  }
}

function strictObject(value: unknown, path: string, allowed: readonly string[], problems: Problems): Record<string, unknown> | null {
  if (!isRecord(value)) {
    problems.add(`${path} must be an object.`)
    return null
  }
  for (const key of Object.keys(value)) {
    if (UNSAFE_KEY.has(key)) problems.add(`${path} has a reserved field name.`)
    else if (FORBIDDEN_KEY.test(key))
      problems.add(`${path}.${key} is not accepted: ingestion never carries evidence, values or credentials.`)
    else if (!allowed.includes(key)) problems.add(`${path}.${key} is not a known field.`)
  }
  return value
}

function text(value: unknown, path: string, max: number, problems: Problems, required = false): string | undefined {
  if (value === undefined) {
    if (required) problems.add(`${path} is required.`)
    return undefined
  }
  if (typeof value !== 'string' || value.length === 0 || value.length > max) {
    problems.add(`${path} must be text of 1 to ${max} characters.`)
    return undefined
  }
  if (hasUnsafeCharacter(value)) {
    problems.add(`${path} contains characters that are not accepted (markup, quotes or control characters).`)
    return undefined
  }
  if (containsSecretPattern(value)) {
    problems.add(`${path} looks like it contains a credential.`)
    return undefined
  }
  return value
}

function pattern(value: unknown, path: string, regex: RegExp, problems: Problems, required = false): string | undefined {
  if (value === undefined) {
    if (required) problems.add(`${path} is required.`)
    return undefined
  }
  if (typeof value !== 'string' || !regex.test(value)) {
    problems.add(`${path} has the wrong format.`)
    return undefined
  }
  return value
}

function integer(value: unknown, path: string, min: number, max: number, problems: Problems): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    problems.add(`${path} must be a whole number from ${min} to ${max}.`)
    return min
  }
  return value
}

/** Parses and validates an ingestion document from its text. `bytes` is the size of the request body as received. */
export function validateScanIngest(raw: string, bytes: number = new TextEncoder().encode(raw).length): IngestResult {
  if (bytes > MAX_INGEST_BYTES) return { ok: false, problems: [`The document is larger than ${MAX_INGEST_BYTES} bytes.`] }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { ok: false, problems: ['The document is not valid JSON.'] }
  }
  const problems = new Problems()
  if (!isRecord(parsed)) return { ok: false, problems: ['The document must be a JSON object.'] }
  if ('reportVersion' in parsed || 'runs' in parsed || 'info' in parsed || 'item' in parsed)
    return { ok: false, problems: ['This looks like a full report, a SARIF file or a collection, not an ingestion document.'] }
  if (parsed.schema !== INGEST_SCHEMA) return { ok: false, problems: [`schema must be "${INGEST_SCHEMA}".`] }
  if (parsed.version !== INGEST_VERSION)
    return { ok: false, problems: [`version ${String(parsed.version)} is not supported; this server reads version ${INGEST_VERSION}.`] }

  const root = strictObject(
    parsed,
    'document',
    ['schema', 'version', 'project', 'run', 'collection', 'engine', 'policy', 'score', 'analysis', 'findings'],
    problems
  )
  if (!root) return { ok: false, problems: problems.list }
  const project = pattern(root.project, 'project', PROJECT, problems)

  const runRaw = strictObject(root.run, 'run', ['origin', 'repository', 'ref', 'commit', 'workflow', 'runId', 'startedAt'], problems)
  if (runRaw && runRaw.origin !== 'ci') problems.add('run.origin must be "ci".')
  const run: ScanIngest['run'] = { origin: 'ci' }
  if (runRaw) {
    const repository = text(runRaw.repository, 'run.repository', 200, problems)
    const ref = text(runRaw.ref, 'run.ref', 200, problems)
    const commit = pattern(runRaw.commit, 'run.commit', COMMIT, problems)
    const workflow = text(runRaw.workflow, 'run.workflow', 200, problems)
    const runId = text(runRaw.runId, 'run.runId', 100, problems)
    const startedAt = text(runRaw.startedAt, 'run.startedAt', 40, problems)
    if (startedAt && Number.isNaN(Date.parse(startedAt))) problems.add('run.startedAt must be an ISO date and time.')
    Object.assign(run, {
      ...(repository ? { repository } : {}),
      ...(ref ? { ref } : {}),
      ...(commit ? { commit } : {}),
      ...(workflow ? { workflow } : {}),
      ...(runId ? { runId } : {}),
      ...(startedAt ? { startedAt } : {}),
    })
  }

  const collectionRaw = strictObject(root.collection, 'collection', ['name', 'sha256', 'bytes', 'requests'], problems)
  const collection = {
    name: collectionRaw ? (text(collectionRaw.name, 'collection.name', 200, problems, true) ?? '') : '',
    sha256: collectionRaw ? (pattern(collectionRaw.sha256, 'collection.sha256', HEX64, problems, true) ?? '') : '',
    bytes: collectionRaw ? integer(collectionRaw.bytes, 'collection.bytes', 0, 2_000_000_000, problems) : 0,
    requests: collectionRaw ? integer(collectionRaw.requests, 'collection.requests', 0, 1_000_000, problems) : 0,
  }

  const engineRaw = strictObject(root.engine, 'engine', ['version', 'rulesetDigest'], problems)
  const engine = {
    version: engineRaw ? (text(engineRaw.version, 'engine.version', 40, problems, true) ?? '') : '',
    rulesetDigest: engineRaw ? (pattern(engineRaw.rulesetDigest, 'engine.rulesetDigest', HEX_DIGEST, problems, true) ?? '') : '',
  }

  const policyRaw = strictObject(root.policy, 'policy', ['digest', 'mode'], problems)
  if (policyRaw && policyRaw.mode !== 'open' && policyRaw.mode !== 'governed') problems.add('policy.mode must be "open" or "governed".')
  const policy = {
    digest: policyRaw ? (pattern(policyRaw.digest, 'policy.digest', HEX_DIGEST, problems, true) ?? '') : '',
    mode: policyRaw?.mode === 'governed' ? ('governed' as const) : ('open' as const),
  }

  const scoreRaw = strictObject(root.score, 'score', ['total', 'security', 'hygiene'], problems)
  const score = {
    total: scoreRaw ? integer(scoreRaw.total, 'score.total', 0, 100, problems) : 0,
    security: scoreRaw ? integer(scoreRaw.security, 'score.security', 0, 100, problems) : 0,
    hygiene: scoreRaw ? integer(scoreRaw.hygiene, 'score.hygiene', 0, 100, problems) : 0,
  }

  if (root.analysis !== 'complete' && root.analysis !== 'partial') problems.add('analysis must be "complete" or "partial".')

  const findings: IngestFinding[] = []
  if (!Array.isArray(root.findings)) problems.add('findings must be a list.')
  else if (root.findings.length > MAX_INGEST_FINDINGS) problems.add(`findings can hold at most ${MAX_INGEST_FINDINGS} entries.`)
  else {
    const seen = new Set<string>()
    root.findings.forEach((entry, index) => {
      const path = `findings[${index}]`
      const item = strictObject(entry, path, ['ruleId', 'severity', 'fingerprint', 'requestId', 'location'], problems)
      if (!item) return
      if (typeof item.ruleId !== 'string' || !isRuleId(item.ruleId)) problems.add(`${path}.ruleId is not a rule this server knows.`)
      if (typeof item.severity !== 'string' || !SEVERITIES.includes(item.severity))
        problems.add(`${path}.severity must be critical, warning or info.`)
      const fingerprint = pattern(item.fingerprint, `${path}.fingerprint`, HEX64, problems, true)
      if (fingerprint) {
        if (seen.has(fingerprint)) problems.add(`${path}.fingerprint appears twice.`)
        seen.add(fingerprint)
      }
      const requestId = text(item.requestId, `${path}.requestId`, 200, problems)
      const location = text(item.location, `${path}.location`, 200, problems)
      if (problems.list.length === 0 && fingerprint)
        findings.push({
          ruleId: item.ruleId as string,
          severity: item.severity as IngestFinding['severity'],
          fingerprint,
          ...(requestId ? { requestId } : {}),
          ...(location ? { location } : {}),
        })
    })
  }

  if (problems.list.length > 0) return { ok: false, problems: problems.list }
  return {
    ok: true,
    scan: {
      schema: INGEST_SCHEMA,
      version: INGEST_VERSION,
      ...(project ? { project } : {}),
      run,
      collection,
      engine,
      policy,
      score,
      analysis: root.analysis as ScanIngest['analysis'],
      findings,
    },
  }
}
