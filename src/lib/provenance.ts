import type { AuditOptions } from './auditor'
import type { ParsedCollection } from './parser'
import { POLICY_VERSION } from './policy'
import { RULE_LIST } from './rules'
import { sha256Hex } from './sha256'
import type { ScoreWeights } from './severity'

/**
 * What a result was made with: the engine and its rules, the effective policy, the rule packs that ran, the exact input
 * and the environments that were applied. Two scans with the same provenance on the same input give the same findings; a
 * difference in any field explains why two results differ. Only names, counts and digests are recorded, never values.
 */
export interface ScanProvenance {
  engine: { version: string; ruleset: { rules: number; digest: string } }
  policy: { version: number; digest: string; disabledRules: number; severityOverrides: number; suppressions: number }
  packs: string[]
  input: { sha256: string; bytes: number; revision?: number }
  environments: { name: string; kind: string; variables: number; namesDigest: string }[]
}

const encoder = new TextEncoder()

/** JSON with sorted keys, so equal data always has the same text and the same digest. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : 1))
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`
  }
  return JSON.stringify(value)
}

/** Digest of the rule list: ids, default severities, categories and packs. It changes when a rule is added, removed or changed. */
export function rulesetDigest(): { rules: number; digest: string } {
  const rules = RULE_LIST.map((rule) => [rule.id, rule.severity, rule.category, rule.pack])
  return { rules: rules.length, digest: sha256Hex(canonicalJson(rules)).slice(0, 16) }
}

/** Digest of what decides the findings and the score: disabled rules, severities, packs, suppressions and weights. */
export function policyDigest(audit: AuditOptions, weights: ScoreWeights): string {
  const suppressions = [...(audit.suppressions ?? [])]
    .map((item) => [item.ruleId, item.request ?? '', item.location ?? '', item.reason, item.expires ?? ''])
    .sort((a, b) => (canonicalJson(a) < canonicalJson(b) ? -1 : 1))
  return sha256Hex(
    canonicalJson({
      version: POLICY_VERSION,
      disabledRules: [...(audit.disabledRules ?? [])].sort(),
      severityOverrides: audit.severityOverrides ?? {},
      rulePacks: audit.rulePacks ?? null,
      suppressions,
      weights,
    })
  ).slice(0, 16)
}

export interface ProvenanceInput {
  appVersion?: string
  parsed: ParsedCollection
  /** The effective audit options the findings were produced with. */
  audit: AuditOptions
  weights: ScoreWeights
  /** `AuditResult.packs`: the packs that actually ran. */
  packs: readonly string[]
  /** The collection text as scanned. */
  sourceText: string
  /** Revision number when the input came from the library. */
  revision?: number
}

export function buildProvenance(input: ProvenanceInput): ScanProvenance {
  const { audit, parsed } = input
  return {
    engine: { version: input.appVersion ?? 'unknown', ruleset: rulesetDigest() },
    policy: {
      version: POLICY_VERSION,
      digest: policyDigest(audit, input.weights),
      disabledRules: audit.disabledRules?.length ?? 0,
      severityOverrides: Object.keys(audit.severityOverrides ?? {}).length,
      suppressions: audit.suppressions?.length ?? 0,
    },
    packs: [...input.packs].sort(),
    input: {
      sha256: sha256Hex(input.sourceText),
      bytes: encoder.encode(input.sourceText).length,
      ...(input.revision !== undefined ? { revision: input.revision } : {}),
    },
    environments: (parsed.environments ?? []).map((environment) => ({
      name: environment.name,
      kind: environment.kind,
      variables: environment.variables.length,
      namesDigest: sha256Hex(canonicalJson(environment.variables.map((variable) => variable.key).sort())).slice(0, 16),
    })),
  }
}

/** One line for logs and summaries. */
export function provenanceSummary(provenance: ScanProvenance): string {
  return `engine ${provenance.engine.version}, ruleset ${provenance.engine.ruleset.digest.slice(0, 8)}, policy ${provenance.policy.digest.slice(0, 8)}, input ${provenance.input.sha256.slice(0, 8)}`
}
