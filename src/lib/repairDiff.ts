import {
  applyRepairPlan,
  type RepairFix,
  type RepairFixKind,
  type RepairPlan,
  type RepairRiskLevel,
  type RequestExclusions,
} from './repairEngine'
import { redactSecretsInText } from './secretPatterns'

export type DiffOperation = 'add' | 'remove' | 'replace'

export interface DiffEntry {
  fixId: string
  /** RFC 6901 pointer into the collection file. */
  pointer: string
  operation: DiffOperation
  risk: RepairRiskLevel
  /** Masked: a literal value is never shown unless the fix kind cannot involve a secret. */
  before?: string
  after?: string
}

export interface DiffFixSummary {
  fixId: string
  title: string
  kind: RepairFixKind
  risk: RepairRiskLevel
  changes: number
  /** Collection variables the fix needs, which each environment must define. */
  variables: string[]
  /** True when the fix changes an `auth` block (a request, a folder or the collection), which child items may inherit. */
  authChange: boolean
  /** Environments of the open collection that must define the variables. */
  environments: string[]
}

export interface RepairDiff {
  entries: DiffEntry[]
  fixes: DiffFixSummary[]
  truncated: boolean
}

const MAX_ENTRIES = 2000
const MAX_SHOWN = 120

/** Fix kinds whose old and new values are addresses or flags, never credentials. Everything else is masked. */
const PLAIN_KINDS: ReadonlySet<RepairFixKind> = new Set([
  'hardcodedBaseUrl',
  'environmentUrl',
  'insecureHttp',
  'tlsVerification',
  'oauthPkce',
  'oauthState',
  'emptyHeaders',
  'missingDescription',
  'collectionVariables',
  'undefinedVariables',
])
const VARIABLE_KINDS: ReadonlySet<RepairFixKind> = new Set([
  'hardcodedBaseUrl',
  'environmentUrl',
  'hardcodedAuthToken',
  'hardcodedApiKey',
  'basicAuthCredentials',
  'bodySecrets',
  'querySecrets',
  'authHelperSecrets',
  'tenantVariables',
])

/** A value made only of variable references, optionally after an auth scheme word such as `Bearer`. */
const ONLY_VARIABLES = /^(?:[A-Za-z]+\s+)?(?:\{\{[^{}\s]+\}\})+$/

const escapePointer = (key: string) => key.replace(/~/g, '~0').replace(/\//g, '~1')

/** A value for display. Variable references and simple values stay readable; a literal that could be a secret is reduced to its length. */
export function maskDiffValue(value: unknown, kind: RepairFixKind): string {
  if (value === undefined) return ''
  if (typeof value === 'string') {
    if (value === '') return '(empty)'
    if (ONLY_VARIABLES.test(value)) return truncate(value)
    if (PLAIN_KINDS.has(kind)) return truncate(redactSecretsInText(value))
    return `[masked, ${value.length} characters]`
  }
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return String(value)
  // Objects and arrays are shown as a shape only; their members are separate entries when they change.
  return Array.isArray(value) ? `[array of ${value.length}]` : '[object]'
}

const truncate = (text: string) => (text.length > MAX_SHOWN ? `${text.slice(0, MAX_SHOWN)}...` : text)

function walk(
  before: unknown,
  after: unknown,
  pointer: string,
  out: Array<{ pointer: string; operation: DiffOperation; before?: unknown; after?: unknown }>
) {
  if (out.length > MAX_ENTRIES) return
  if (JSON.stringify(before) === JSON.stringify(after)) return
  const bothContainers =
    typeof before === 'object' &&
    before !== null &&
    typeof after === 'object' &&
    after !== null &&
    Array.isArray(before) === Array.isArray(after)
  if (!bothContainers) {
    if (before === undefined) out.push({ pointer, operation: 'add', after })
    else if (after === undefined) out.push({ pointer, operation: 'remove', before })
    else out.push({ pointer, operation: 'replace', before, after })
    return
  }
  if (Array.isArray(before) && Array.isArray(after)) {
    const length = Math.max(before.length, after.length)
    for (let index = 0; index < length; index += 1) walk(before[index], after[index], `${pointer}/${index}`, out)
    return
  }
  const left = before as Record<string, unknown>
  const right = after as Record<string, unknown>
  for (const key of new Set([...Object.keys(left), ...Object.keys(right)]))
    walk(left[key], right[key], `${pointer}/${escapePointer(key)}`, out)
}

/**
 * Applies the selected fixes one at a time and records every changed field with the fix that changed it. Nothing is
 * written anywhere: the diff is computed on a copy.
 */
export function buildRepairDiff(
  rawJson: unknown,
  plan: RepairPlan,
  selectedFixIds: readonly string[],
  excluded?: RequestExclusions,
  environments: readonly string[] = []
): RepairDiff {
  const entries: DiffEntry[] = []
  const fixes: DiffFixSummary[] = []
  const selected = new Set(selectedFixIds)
  let current = rawJson
  let truncated = false
  for (const fix of plan.fixes as RepairFix[]) {
    if (!selected.has(fix.id) || fix.status !== 'auto') continue
    const { fixedJson } = applyRepairPlan(current, [fix.id], plan, excluded)
    const raw: Array<{ pointer: string; operation: DiffOperation; before?: unknown; after?: unknown }> = []
    walk(current, fixedJson, '', raw)
    if (raw.length > MAX_ENTRIES) truncated = true
    for (const item of raw.slice(0, MAX_ENTRIES)) {
      if (entries.length >= MAX_ENTRIES) {
        truncated = true
        break
      }
      entries.push({
        fixId: fix.id,
        pointer: item.pointer || '/',
        operation: item.operation,
        risk: fix.risk,
        ...(item.before !== undefined ? { before: maskDiffValue(item.before, fix.kind) } : {}),
        ...(item.after !== undefined ? { after: maskDiffValue(item.after, fix.kind) } : {}),
      })
    }
    fixes.push({
      fixId: fix.id,
      title: fix.title,
      kind: fix.kind,
      risk: fix.risk,
      changes: raw.length,
      variables: [...new Set((fix.variablesToEnsure ?? []).map((variable) => variable.key))].sort(),
      authChange: raw.some((item) => /\/auth(\/|$)/.test(item.pointer)),
      environments: VARIABLE_KINDS.has(fix.kind) ? [...environments] : [],
    })
    current = fixedJson
  }
  return { entries, fixes, truncated }
}

/** The same content as plain text, for the clipboard and the downloadable preview report. Built only from masked entries. */
export function repairDiffReport(diff: RepairDiff): string {
  const lines = [
    'PostScope repair preview',
    `${diff.entries.length} changed field(s) in ${diff.fixes.length} fix(es)${diff.truncated ? ' (truncated)' : ''}`,
    '',
  ]
  for (const fix of diff.fixes) {
    lines.push(`## ${fix.title} (${fix.risk} risk, ${fix.changes} change(s))`)
    if (fix.variables.length)
      lines.push(
        `Needs variable(s): ${fix.variables.join(', ')}${fix.environments.length ? `; define in environments: ${fix.environments.join(', ')}` : ''}`
      )
    if (fix.authChange) lines.push('Changes an auth block: items that inherit it are affected.')
    for (const entry of diff.entries.filter((item) => item.fixId === fix.fixId))
      lines.push(
        `${entry.operation.padEnd(7)} ${entry.pointer}${entry.before !== undefined ? `  ${entry.before}` : ''}${entry.after !== undefined ? `  ->  ${entry.after}` : ''}`
      )
    lines.push('')
  }
  return lines.join('\n')
}
