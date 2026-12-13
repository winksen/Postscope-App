import { runAuditDetailed, type AuditOptions } from './auditor'
import type { ParsedCollection } from './parser'
import { OPTIONAL_PACK_IDS, packMode } from './rulePacks'
import { RULES, isRuleId } from './rules'
import type { ProjectConfig } from './projectConfig'

/** A change between two policies, in words a reviewer can read before publishing. */
export function summarizePolicyChange(before: ProjectConfig | null, after: ProjectConfig): string[] {
  const lines: string[] = []
  const was = new Set(before?.disabledRules ?? [])
  const now = new Set(after.disabledRules ?? [])
  for (const rule of [...now].filter((id) => !was.has(id)).sort()) lines.push(`Switches off ${rule}`)
  for (const rule of [...was].filter((id) => !now.has(id)).sort()) lines.push(`Switches ${rule} back on`)

  const oldSeverity = before?.severityOverrides ?? {}
  const newSeverity = after.severityOverrides ?? {}
  for (const rule of [...new Set([...Object.keys(oldSeverity), ...Object.keys(newSeverity)])].sort()) {
    const fallback = isRuleId(rule) ? RULES[rule].severity : 'default'
    const from = oldSeverity[rule] ?? fallback
    const to = newSeverity[rule] ?? fallback
    if (from !== to) lines.push(`${rule}: severity ${from} to ${to}`)
  }
  for (const id of OPTIONAL_PACK_IDS) {
    const from = packMode(before?.rulePacks, id)
    const to = packMode(after.rulePacks, id)
    if (from !== to) lines.push(`Pack ${id}: ${from} to ${to}`)
  }
  const oldWeights = JSON.stringify(before?.weights ?? null)
  if (oldWeights !== JSON.stringify(after.weights ?? null) && (before?.weights || after.weights)) lines.push('Score weights change')
  const sup = (config: ProjectConfig | null) => (config?.suppressions?.length ?? 0) + (config?.allowlists?.length ?? 0)
  if (sup(before) !== sup(after)) lines.push(`Suppressions: ${sup(before)} to ${sup(after)}`)
  if (JSON.stringify(before?.privacy ?? null) !== JSON.stringify(after.privacy ?? null) && (before?.privacy || after.privacy))
    lines.push('Sharing profile changes')
  return lines
}

export interface FindingImpact {
  /** Rules that report on this collection only under the new policy. */
  appear: { ruleId: string; severity: string }[]
  /** Rules that stop reporting under the new policy. */
  disappear: { ruleId: string; severity: string }[]
  /** Rules that keep reporting at a different severity. */
  changed: { ruleId: string; from: string; to: string }[]
}

/** Which findings of one collection change when the policy changes. Both runs use the same engine as every other scan. */
export function findingImpact(parsed: ParsedCollection, before: AuditOptions, after: AuditOptions): FindingImpact {
  const run = (options: AuditOptions) => {
    // The audit only adds `identity` to the collection itself, so a shallow copy is enough: requests and bodies are shared.
    const copy = { ...parsed }
    return new Map(runAuditDetailed(copy, options).findings.map((finding) => [finding.ruleId, finding.severity]))
  }
  const old = run(before)
  const next = run(after)
  const impact: FindingImpact = { appear: [], disappear: [], changed: [] }
  for (const [ruleId, severity] of next) {
    if (!old.has(ruleId)) impact.appear.push({ ruleId, severity })
    else if (old.get(ruleId) !== severity) impact.changed.push({ ruleId, from: old.get(ruleId) as string, to: severity })
  }
  for (const [ruleId, severity] of old) if (!next.has(ruleId)) impact.disappear.push({ ruleId, severity })
  return impact
}
