import { RULE_LIST } from './rules'
import { RULE_PACK_IDS, type RulePackId } from './rulePacks'
import type { Severity } from './severity'

/**
 * Rule maintenance (V0.4.31). Each pack has a named maintainer, source references, a review date and a fixture
 * requirement. The rule contract is the part of a rule that other people rely on: its id, title, severity and pack.
 * Baselines record it, so a baseline can warn when a rule changed in a way that makes old results incomparable.
 */
export interface PackMaintenance {
  /** Who answers for the pack's rules. A role or team handle, never a person's private contact. */
  maintainer: string
  /** Standards, vendor documentation or advisories the rules are based on. */
  sources: string[]
  /** Last review of the pack's rules against its sources (`YYYY-MM-DD`). */
  reviewedOn: string
  /** What a new or changed rule in this pack must bring. */
  fixtures: string
}

export const PACK_MAINTENANCE: Record<RulePackId, PackMaintenance> = {
  core: {
    maintainer: 'core-rules',
    sources: ['OWASP API Security Top 10 (2023)', 'CWE-798, CWE-319, CWE-295', 'NIST SP 800-53 Rev. 5 IA-5, SC-8'],
    reviewedOn: '2026-12-09',
    fixtures: 'A positive and a negative case in tests/corpus/cases.ts, plus a unit test that names the rule id.',
  },
  'iam-am': {
    maintainer: 'identity-rules',
    sources: [
      'RFC 9700 (OAuth 2.0 Security BCP)',
      'RFC 7636 (PKCE)',
      'RFC 7009 (token revocation)',
      'OpenID Connect Core 1.0',
      'SAML 2.0 Core',
    ],
    reviewedOn: '2026-12-09',
    fixtures: 'A corpus case for the platform it applies to and a test in tests/iam*.test.ts that names the rule id.',
  },
  'iam-iga': {
    maintainer: 'identity-rules',
    sources: ['RFC 7644 (SCIM protocol)', 'RFC 7643 (SCIM schema)', 'NIST SP 800-53 AC-2'],
    reviewedOn: '2026-12-09',
    fixtures:
      'A corpus case, a test that names the rule id, and the absence wording from docs/DETECTION_QUALITY.md for any missing-control rule.',
  },
  'iam-pam': {
    maintainer: 'identity-rules',
    sources: ['NIST SP 800-53 AC-6', 'Vendor vault and PAM API documentation', 'CIS Controls v8 5.4'],
    reviewedOn: '2026-12-09',
    fixtures: 'A corpus case and a test that names the rule id; fake credentials are built at runtime.',
  },
  'iam-platform': {
    maintainer: 'identity-rules',
    sources: ['Identity platform vendor documentation and deprecation notices'],
    reviewedOn: '2026-12-09',
    fixtures: 'A test with a dated reference to the vendor notice the rule is based on.',
  },
  quality: {
    maintainer: 'quality-rules',
    sources: ['Postman collection format v2.1', 'OpenAPI 3.1 conventions for examples and versioning'],
    reviewedOn: '2026-12-09',
    fixtures: 'A positive and a negative fixture in tests/qualityPack.test.ts; wording must describe the export, not the service.',
  },
}

export interface RuleContractEntry {
  title: string
  severity: Severity
  pack: RulePackId
}

export type RuleContract = Record<string, RuleContractEntry>

/** The id, title, severity and pack of every rule. Ids and titles stay stable; a change to any field is reported. */
export function currentRuleContract(): RuleContract {
  return Object.fromEntries(RULE_LIST.map((rule) => [rule.id, { title: rule.title, severity: rule.severity, pack: rule.pack }]))
}

export interface ContractChange {
  ruleId: string
  kind: 'added' | 'removed' | 'retitled' | 'severity' | 'pack'
  text: string
}

/** What changed between two contracts. Removed, retitled, re-severitied and moved rules are incompatible with old results. */
export function diffRuleContracts(before: RuleContract, after: RuleContract): ContractChange[] {
  const changes: ContractChange[] = []
  for (const ruleId of Object.keys(before).sort()) {
    const was = before[ruleId]
    const now = after[ruleId]
    if (!now) changes.push({ ruleId, kind: 'removed', text: `${ruleId} was removed` })
    else {
      if (was.severity !== now.severity)
        changes.push({ ruleId, kind: 'severity', text: `${ruleId} severity ${was.severity} to ${now.severity}` })
      if (was.title !== now.title) changes.push({ ruleId, kind: 'retitled', text: `${ruleId} was retitled` })
      if (was.pack !== now.pack) changes.push({ ruleId, kind: 'pack', text: `${ruleId} moved from pack ${was.pack} to ${now.pack}` })
    }
  }
  for (const ruleId of Object.keys(after).sort()) if (!before[ruleId]) changes.push({ ruleId, kind: 'added', text: `${ruleId} is new` })
  return changes
}

/** Compact form stored in a baseline: `severity|pack|title hash`. Titles are hashed to keep the file small and readable. */
export function compactContract(contract: RuleContract, hash: (text: string) => string): Record<string, string> {
  return Object.fromEntries(Object.entries(contract).map(([id, entry]) => [id, `${entry.severity}|${entry.pack}|${hash(entry.title)}`]))
}

/** Incompatible changes between a baseline's recorded contract and the current one, in words. Additions are not incompatible. */
export function incompatibleChanges(recorded: Record<string, string>, current: Record<string, string>): string[] {
  const out: string[] = []
  for (const id of Object.keys(recorded).sort()) {
    const was = recorded[id]
    const now = current[id]
    if (!now) out.push(`${id} was removed`)
    else if (was !== now) {
      const [wasSeverity, wasPack, wasTitle] = was.split('|')
      const [nowSeverity, nowPack, nowTitle] = now.split('|')
      if (wasSeverity !== nowSeverity) out.push(`${id} severity ${wasSeverity} to ${nowSeverity}`)
      if (wasPack !== nowPack) out.push(`${id} moved from ${wasPack} to ${nowPack}`)
      if (wasTitle !== nowTitle) out.push(`${id} was retitled`)
    }
  }
  return out
}

export const KNOWN_PACKS: readonly RulePackId[] = RULE_PACK_IDS
