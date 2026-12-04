import type { AuditOptions } from './auditor'
import type { ParsedCollection } from './parser'
import { POLICY_VERSION, type PolicyMode } from './policy'
import { RULE_LIST } from './rules'
import { canonicalJson } from './canonicalJson'
import { analysisLimits } from './analysisLimits'
import { buildCoverage, type Coverage } from './coverage'
import { buildInputManifest, type InputManifest } from './inputManifest'
import { sha256Hex } from './sha256'
import type { ScoreWeights } from './severity'

/**
 * What a result was made with: the engine and its rules, the effective policy, the rule packs that ran, the exact input
 * and the environments that were applied. Two scans with the same provenance on the same input give the same findings; a
 * difference in any field explains why two results differ. Only names, counts and digests are recorded, never values.
 */
export type RunOrigin = 'browser' | 'cli' | 'ci'

export interface ScanProvenance {
  engine: { version: string; ruleset: { rules: number; digest: string } }
  policy: { version: number; digest: string; mode: PolicyMode; disabledRules: number; severityOverrides: number; suppressions: number }
  /** Where the scan ran. Only `ci` can satisfy a release gate, and only when its policy mode is `governed`. */
  run: { origin: RunOrigin }
  packs: string[]
  input: { sha256: string; bytes: number; revision?: number }
  environments: { name: string; kind: string; variables: number; namesDigest: string }[]
  /** Ordered inputs, the environment that was applied and why, and anything that could not be resolved. */
  manifest?: InputManifest
  /** What was not checked or not shown: disabled rules, packs that were off, suppressions, unresolved inputs. */
  coverage?: Coverage
}

export { canonicalJson }

const encoder = new TextEncoder()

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
      allowlists: [...(audit.allowlists ?? [])],
      identityContext: audit.identityContext ?? null,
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
  policyMode?: PolicyMode
  origin?: RunOrigin
  /** Raw environment and globals texts, in the order supplied. */
  environmentTexts?: readonly string[]
  environmentLabels?: readonly string[]
  /** Environment asked for by name; when it is not among the inputs no environment is applied and the result says so. */
  requestedEnvironment?: string
  unresolved?: readonly string[]
  /** Counts for the coverage summary. */
  activeFindings?: number
  suppressedCount?: number
}

export function buildProvenance(input: ProvenanceInput): ScanProvenance {
  const { audit, parsed } = input
  const manifest = buildInputManifest({
    parsed,
    sourceText: input.sourceText,
    environmentTexts: input.environmentTexts,
    environmentLabels: input.environmentLabels,
    requested: input.requestedEnvironment,
    unresolved: input.unresolved,
  })
  return {
    engine: { version: input.appVersion ?? 'unknown', ruleset: rulesetDigest() },
    policy: {
      version: POLICY_VERSION,
      digest: policyDigest(audit, input.weights),
      mode: input.policyMode ?? 'open',
      disabledRules: audit.disabledRules?.length ?? 0,
      severityOverrides: Object.keys(audit.severityOverrides ?? {}).length,
      suppressions: (audit.suppressions?.length ?? 0) + (audit.allowlists?.length ?? 0),
    },
    run: { origin: input.origin ?? 'browser' },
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
    manifest,
    coverage: buildCoverage({
      requests: parsed.requests.length,
      audit,
      packs: input.packs,
      active: input.activeFindings ?? 0,
      limits: analysisLimits(parsed),
      suppressed: input.suppressedCount ?? 0,
      unresolved: manifest.unresolved,
    }),
  }
}

/** One line for logs and summaries. */
export function provenanceSummary(provenance: ScanProvenance): string {
  return `engine ${provenance.engine.version}, ruleset ${provenance.engine.ruleset.digest.slice(0, 8)}, policy ${provenance.policy.digest.slice(0, 8)}, input ${provenance.input.sha256.slice(0, 8)}`
}

/** Why a result cannot satisfy a release gate, or null when it can. A preview or an open result is for experiments; a browser run is not trusted. */
export function gateRefusal(provenance: ScanProvenance | undefined): string | null {
  if (!provenance) return 'the result carries no provenance'
  if (provenance.manifest?.unresolved.length) return `inputs are unresolved: ${provenance.manifest.unresolved[0]}`
  if (provenance.policy.mode === 'open') return 'no deployment minimums are configured, so nothing is governed'
  if (provenance.policy.mode === 'preview') return 'local settings changed the result, so it is a preview'
  if (provenance.run.origin !== 'ci')
    return `the scan ran in the ${provenance.run.origin === 'browser' ? 'browser' : 'command line outside CI'}, which is not a trusted run`
  return null
}
