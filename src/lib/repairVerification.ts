import { runAuditDetailed, type AuditOptions, type Finding } from './auditor'
import { parseCollection } from './parser'
import { containsSecretPattern, isLikelySecretValue, isSensitiveKey } from './secretPatterns'
import { hasVariableReference } from './variables'
import { walk, type RawChange } from './repairDiff'
import { verifyRepair, type InvariantReport } from './repairInvariants'
import type { RepairPlan, SkippedRepair } from './repairEngine'

/** One place a finding was reported: a rule on a request (or on the collection). */
export interface OccurrenceKey {
  ruleId: string
  requestId: string
}

export interface ResidualLocation {
  /** JSON pointer of the value; the value itself is never kept. */
  pointer: string
  /** Why it is reported: matched a secret pattern, sits under a sensitive name, or repeats a literal a fix removed. */
  reason: 'pattern' | 'sensitive-name' | 'removed-literal'
  length: number
}

export interface RepairVerification {
  /** `verified` only when nothing remains, nothing was introduced and every selected fix could be checked. */
  verdict: 'verified' | 'incomplete' | 'failed'
  fixed: OccurrenceKey[]
  remaining: OccurrenceKey[]
  introduced: OccurrenceKey[]
  /** Selected fixes the engine skipped, and selected fixes whose rule the policy turns off: nothing could confirm them. */
  unverified: string[]
  residual: ResidualLocation[]
  invariants: InvariantReport
  reasons: string[]
}

const COLLECTION = '(collection)'

export function occurrencesOf(findings: readonly Finding[]): OccurrenceKey[] {
  const keys = new Map<string, OccurrenceKey>()
  for (const finding of findings) {
    const ids = finding.affected.length ? finding.affected : [COLLECTION]
    for (const requestId of ids) keys.set(`${finding.ruleId}|${requestId}`, { ruleId: finding.ruleId, requestId })
  }
  return [...keys.values()].sort((a, b) => (a.ruleId + a.requestId < b.ruleId + b.requestId ? -1 : 1))
}

const keyOf = (item: OccurrenceKey) => `${item.ruleId}|${item.requestId}`

const escapePointer = (key: string) => key.replace(/~/g, '~0').replace(/\//g, '~1')

/** Every string leaf of the collection with its pointer and the name of the field that holds it. */
function stringLeaves(value: unknown, pointer: string, name: string, out: Array<{ pointer: string; name: string; text: string }>) {
  if (typeof value === 'string') out.push({ pointer: pointer || '/', name, text: value })
  else if (Array.isArray(value)) value.forEach((item, index) => stringLeaves(item, `${pointer}/${index}`, name, out))
  else if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    // Postman stores `{ key, value }` pairs: the key names the value.
    const pairName = typeof record.key === 'string' ? record.key : undefined
    for (const [key, child] of Object.entries(record))
      stringLeaves(child, `${pointer}/${escapePointer(key)}`, key === 'value' && pairName ? pairName : key, out)
  }
}

/**
 * Checks for sensitive literals that the repair should have removed, without using the auditor: pattern matches, literals under
 * credential-like names, and literals that a fix removed which still appear somewhere else. Only pointers and lengths are returned.
 */
export function findResidualSecrets(before: unknown, after: unknown): ResidualLocation[] {
  const changes: RawChange[] = []
  walk(before, after, '', changes)
  const removed = new Set(
    changes
      .filter((change) => typeof change.before === 'string' && change.before.length >= 8 && !hasVariableReference(change.before))
      .map((change) => change.before as string)
  )
  const leaves: Array<{ pointer: string; name: string; text: string }> = []
  stringLeaves(after, '', '', leaves)
  const found = new Map<string, ResidualLocation>()
  for (const leaf of leaves) {
    if (!leaf.text || hasVariableReference(leaf.text)) continue
    // Only places the repair worked on are held to this check; a literal nobody asked about is the auditor's business.
    const touched = changes.some((change) => leaf.pointer === change.pointer || leaf.pointer.startsWith(`${change.pointer}/`))
    let reason: ResidualLocation['reason'] | undefined
    if (removed.has(leaf.text)) reason = 'removed-literal'
    else if (touched && containsSecretPattern(leaf.text)) reason = 'pattern'
    else if (touched && isSensitiveKey(leaf.name) && isLikelySecretValue(leaf.text)) reason = 'sensitive-name'
    if (reason) found.set(leaf.pointer, { pointer: leaf.pointer, reason, length: leaf.text.length })
  }
  return [...found.values()].sort((a, b) => (a.pointer < b.pointer ? -1 : 1))
}

export interface VerifyInput {
  before: unknown
  after: unknown
  beforeFindings: readonly Finding[]
  /** The policy the first scan used, so both scans agree on what counts. */
  audit: AuditOptions
  plan: RepairPlan
  selectedFixIds: readonly string[]
  skipped?: readonly SkippedRepair[]
}

/** Scans the repaired collection again with the same effective policy and compares it with the scan before the repair. */
export function verifyRepairedCollection(input: VerifyInput): RepairVerification {
  const rescan = runAuditDetailed(parseCollection(input.after), input.audit).findings
  const was = new Map(occurrencesOf(input.beforeFindings).map((item) => [keyOf(item), item]))
  const is = new Map(occurrencesOf(rescan).map((item) => [keyOf(item), item]))
  const fixed = [...was].filter(([key]) => !is.has(key)).map(([, item]) => item)
  const remaining = [...was].filter(([key]) => is.has(key)).map(([, item]) => item)
  const introduced = [...is].filter(([key]) => !was.has(key)).map(([, item]) => item)

  const selected = input.plan.fixes.filter((fix) => input.selectedFixIds.includes(fix.id) && fix.status === 'auto')
  const disabled = new Set(input.audit.disabledRules ?? [])
  const unverified = [
    ...new Set([
      ...(input.skipped ?? []).map((item) => item.fixId),
      ...selected
        .filter((fix) => disabled.has(input.beforeFindings.find((finding) => finding.id === fix.sourceFindingId)?.ruleId ?? ''))
        .map((fix) => fix.id),
    ]),
  ].sort()
  const residual = findResidualSecrets(input.before, input.after)
  const invariants = verifyRepair(input.before, input.after, input.plan, input.selectedFixIds)

  const reasons: string[] = []
  if (introduced.length) reasons.push(`${introduced.length} finding(s) were introduced by the repair`)
  if (residual.length) reasons.push(`${residual.length} sensitive location(s) still hold a literal value`)
  if (invariants.violations.length) reasons.push(invariants.violations[0])
  if (remaining.length) reasons.push(`${remaining.length} finding(s) remain`)
  if (unverified.length) reasons.push(`${unverified.length} fix(es) could not be confirmed`)
  const verdict: RepairVerification['verdict'] =
    introduced.length || residual.length || invariants.violations.length
      ? 'failed'
      : remaining.length || unverified.length
        ? 'incomplete'
        : 'verified'
  return { verdict, fixed, remaining, introduced, unverified, residual, invariants, reasons }
}
