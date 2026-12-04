import type { Finding } from './auditor'
import { incompatibleChanges } from './ruleGovernance'
import { findingOccurrences, splitFindingByOccurrence } from './occurrences'

/**
 * A baseline records the occurrences that exist today so CI can fail only on new ones. Entries hold rule ids,
 * request ids and evidence locations (never values), so the file is safe to commit and review.
 */
export interface BaselineEntry {
  fingerprint: string
  ruleId: string
  requestId?: string
  location?: string
}

/**
 * What a version 2 baseline is bound to: the collections it was written for, the analysis policies and the engine.
 * A baseline that is bound to another collection or policy must not hide findings; changing the policy needs a rebase.
 */
export interface BaselineBinding {
  sources: string[]
  policies: string[]
  engine: {
    version: string
    ruleset: string
    /** Rule contract at the time (`severity|pack|title hash` per rule), to name incompatible changes. */ contract?: Record<string, string>
  }
}

export interface Baseline {
  version: 1 | 2
  binding?: BaselineBinding
  tool: 'PostScope'
  createdAt: string
  entries: BaselineEntry[]
}

export function buildBaseline(findings: Finding[], createdAt: Date = new Date(), binding?: BaselineBinding): Baseline {
  const byFingerprint = new Map<string, BaselineEntry>()
  for (const finding of findings) {
    for (const item of findingOccurrences(finding)) {
      byFingerprint.set(item.fingerprint, {
        fingerprint: item.fingerprint,
        ruleId: item.ruleId,
        requestId: item.requestId,
        location: item.location,
      })
    }
  }
  const entries = [...byFingerprint.values()].sort(
    (a, b) =>
      a.ruleId.localeCompare(b.ruleId) ||
      (a.requestId ?? '').localeCompare(b.requestId ?? '') ||
      (a.location ?? '').localeCompare(b.location ?? '')
  )
  return {
    version: binding ? 2 : 1,
    tool: 'PostScope',
    createdAt: createdAt.toISOString(),
    entries,
    ...(binding
      ? { binding: { ...binding, sources: [...new Set(binding.sources)].sort(), policies: [...new Set(binding.policies)].sort() } }
      : {}),
  }
}

export interface BaselineCheck {
  /** Why the baseline must not be used, or null. */
  refusal: string | null
  /** Why it is used with less trust (a legacy baseline that is not bound to anything). */
  warning: string | null
  binding: 'bound' | 'unbound'
}

/** Checks a baseline against the collection and policy being scanned. `rebase` skips the policy check so it can be replaced. */
export function checkBaseline(
  baseline: Baseline,
  current: { source: string; policy: string; ruleset: string; contract?: Record<string, string> },
  rebase = false
): BaselineCheck {
  const binding = baseline.binding
  if (!binding)
    return {
      refusal: null,
      warning:
        'the baseline is a legacy version 1 file that is not bound to a collection or a policy; write it again with --write-baseline',
      binding: 'unbound',
    }
  if (!binding.sources.includes(current.source))
    return {
      refusal: `the baseline was written for ${binding.sources.map((name) => `"${name}"`).join(', ')}, not "${current.source}"`,
      warning: null,
      binding: 'bound',
    }
  if (!rebase && !binding.policies.includes(current.policy))
    return {
      refusal: 'the analysis policy changed since the baseline was written; review the change and run --rebase-baseline to replace it',
      warning: null,
      binding: 'bound',
    }
  let warning: string | null = null
  if (binding.engine.ruleset !== current.ruleset) {
    const incompatible = binding.engine.contract && current.contract ? incompatibleChanges(binding.engine.contract, current.contract) : []
    warning = incompatible.length
      ? `the baseline was written with a different ruleset and ${incompatible.length} rule(s) changed incompatibly (${incompatible.slice(0, 5).join('; ')}${incompatible.length > 5 ? '; ...' : ''}); review before adopting it, and run --rebase-baseline once you have`
      : 'the baseline was written with a different ruleset; findings from new or changed rules are reported as new'
  }
  return { refusal: null, warning, binding: 'bound' }
}

/** Readable change between two baselines: occurrences added (now accepted) and removed (fixed or gone), by rule. */
export function baselineDelta(before: readonly BaselineEntry[], after: readonly BaselineEntry[]): { added: string[]; removed: string[] } {
  const was = new Set(before.map((entry) => entry.fingerprint))
  const now = new Set(after.map((entry) => entry.fingerprint))
  const count = (entries: readonly BaselineEntry[], keep: (entry: BaselineEntry) => boolean) => {
    const byRule = new Map<string, number>()
    for (const entry of entries) if (keep(entry)) byRule.set(entry.ruleId, (byRule.get(entry.ruleId) ?? 0) + 1)
    return [...byRule].sort(([a], [b]) => a.localeCompare(b)).map(([ruleId, total]) => `${ruleId} x${total}`)
  }
  return { added: count(after, (entry) => !was.has(entry.fingerprint)), removed: count(before, (entry) => !now.has(entry.fingerprint)) }
}

/** Reads a baseline file. Throws a descriptive error for anything that is not a version 1 baseline. */
export function parseBaseline(input: unknown): Baseline {
  if (!input || typeof input !== 'object') throw new Error('not a PostScope baseline')
  const raw = input as { version?: unknown; entries?: unknown; createdAt?: unknown; binding?: unknown }
  if (raw.version !== 1 && raw.version !== 2) throw new Error(`unsupported baseline version ${String(raw.version)}`)
  if (!Array.isArray(raw.entries)) throw new Error('baseline has no entries list')
  const entries: BaselineEntry[] = []
  for (const entry of raw.entries) {
    const item = entry as Partial<BaselineEntry> | null
    if (!item || typeof item.fingerprint !== 'string' || !/^[0-9a-f]{64}$/.test(item.fingerprint) || typeof item.ruleId !== 'string') {
      throw new Error('baseline contains an invalid entry')
    }
    entries.push({
      fingerprint: item.fingerprint,
      ruleId: item.ruleId,
      requestId: typeof item.requestId === 'string' ? item.requestId : undefined,
      location: typeof item.location === 'string' ? item.location : undefined,
    })
  }
  let binding: BaselineBinding | undefined
  if (raw.version === 2) {
    const b = raw.binding as Partial<BaselineBinding> | undefined
    const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === 'string')
    if (!b || !strings(b.sources) || !strings(b.policies) || typeof b.engine?.version !== 'string' || typeof b.engine?.ruleset !== 'string')
      throw new Error('baseline binding is invalid')
    const contract = b.engine.contract
    const validContract = contract && typeof contract === 'object' && Object.values(contract).every((value) => typeof value === 'string')
    binding = {
      sources: b.sources,
      policies: b.policies,
      engine: { version: b.engine.version, ruleset: b.engine.ruleset, ...(validContract ? { contract } : {}) },
    }
  }
  return {
    version: raw.version,
    tool: 'PostScope',
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : '',
    entries,
    ...(binding ? { binding } : {}),
  }
}

/** Removes every occurrence that is in the baseline. Findings with no new occurrence disappear. */
export function applyBaseline(findings: Finding[], baseline: Baseline): { findings: Finding[]; hidden: number } {
  const known = new Set(baseline.entries.map((entry) => entry.fingerprint))
  const remaining: Finding[] = []
  let hidden = 0
  for (const finding of findings) {
    const { kept, matched } = splitFindingByOccurrence(finding, (occurrence) => (known.has(occurrence.fingerprint) ? true : undefined))
    if (matched) hidden += matched.matches.length
    if (kept) remaining.push(kept)
  }
  return { findings: remaining, hidden }
}
