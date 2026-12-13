import { isRuleId } from './rules'
import { isRulePackId, RULE_PACKS, sanitizeRulePacks, type RulePackSettings } from './rulePacks'
import { isSeverity, type ScoreWeights, type Severity, SEVERITY_ORDER, sanitizeScoreWeights } from './severity'
import { isValidDate, type ConfigSuppression } from './suppressions'
import { parseIdentityContext, type IdentityContext } from './iam/context'
import { parseAllowlists, type AllowlistEntry } from './allowlists'
import { migratePolicyDocument } from './policy'
import { parsePinnedPacks, type PinnedPack } from './rulePackArtifact'
import { parseCustomRules, type CustomRuleSet } from './customRules'
import { isReportProfile, REPORT_PROFILES, type ReportPrivacy } from './reportPrivacy'

/** Name of the project file the CLI looks for, from the scanned file's folder upwards. */
export const CONFIG_FILE_NAME = '.postscope.json'

export interface ProjectConfig {
  /** Policy format version. A file without one is a version 0 file and is migrated on read. */
  policyVersion?: number
  disabledRules?: string[]
  severityOverrides?: Record<string, Severity>
  weights?: ScoreWeights
  /** Rule pack selection: `{ "enabled": ["iam-am"], "disabled": ["iam-pam"] }`. Packs in neither list follow `auto`. */
  rulePacks?: RulePackSettings
  suppressions?: ConfigSuppression[]
  /** Reviewed host, path and placeholder allowlists (see `allowlists.ts`). */
  allowlists?: AllowlistEntry[]
  /** Declared platform and workflow context for the identity packs (see `iam/context.ts`). */
  identityContext?: IdentityContext
  /** Sharing profile and the identifiers that must not leave the organization (see `reportPrivacy.ts`). */
  privacy?: Partial<ReportPrivacy>
  /** Declarative team rules (see `customRules.ts`): data only, validated whole or not at all. */
  customRules?: CustomRuleSet
  /** Rule pack files in the repository, pinned by digest (see `rulePackArtifact.ts`). */
  pinnedRulePacks?: PinnedPack[]
  /** Organization overlay files, relative to this file (see `policyOverlay.ts`). */
  extends?: string[]
}

const KEYS = new Set([
  'policyVersion',
  'disabledRules',
  'severityOverrides',
  'weights',
  'rulePacks',
  'suppressions',
  'allowlists',
  'identityContext',
  'privacy',
  'customRules',
  'pinnedRulePacks',
  'extends',
])
const PRIVACY_KEYS = new Set(['profile', 'internalIdentifiers'])
const SUPPRESSION_KEYS = new Set(['ruleId', 'request', 'location', 'reason', 'expires'])

/**
 * Validates a `.postscope.json` document. Unknown keys and unknown rule ids are errors, because a typo would
 * otherwise silently disable nothing (or everything), and suppressions without a reason are rejected.
 */
export function parseProjectConfig(input: unknown): { config: ProjectConfig; errors: string[]; migratedFrom?: number } {
  const errors: string[] = []
  const config: ProjectConfig = {}
  const migration = migratePolicyDocument(input)
  if (migration.errors.length) return { config, errors: migration.errors }
  const raw = migration.document
  config.policyVersion = raw.policyVersion as number

  for (const key of Object.keys(raw)) if (!KEYS.has(key)) errors.push(`unknown key "${key}"`)

  if (raw.disabledRules !== undefined) {
    if (!Array.isArray(raw.disabledRules) || raw.disabledRules.some((rule) => typeof rule !== 'string'))
      errors.push('"disabledRules" must be an array of rule ids')
    else {
      const rules = raw.disabledRules.map((rule) => String(rule).toUpperCase())
      for (const rule of rules) if (!isRuleId(rule)) errors.push(`"disabledRules" has unknown rule "${rule}"`)
      config.disabledRules = rules
    }
  }

  if (raw.severityOverrides !== undefined) {
    const overrides = raw.severityOverrides
    if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides))
      errors.push('"severityOverrides" must be an object of rule id to severity')
    else {
      config.severityOverrides = {}
      for (const [rule, severity] of Object.entries(overrides as Record<string, unknown>)) {
        const id = rule.toUpperCase()
        if (!isRuleId(id)) errors.push(`"severityOverrides" has unknown rule "${rule}"`)
        else if (!isSeverity(severity)) errors.push(`"severityOverrides.${rule}" must be one of ${SEVERITY_ORDER.join(', ')}`)
        else config.severityOverrides[id] = severity
      }
    }
  }

  if (raw.weights !== undefined) {
    const weights = raw.weights
    if (!weights || typeof weights !== 'object' || Array.isArray(weights))
      errors.push('"weights" must be an object such as {"critical": 20, "warning": 8, "info": 2}')
    else {
      for (const [severity, value] of Object.entries(weights as Record<string, unknown>)) {
        if (!isSeverity(severity)) errors.push(`"weights" has unknown severity "${severity}"`)
        else if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 100)
          errors.push(`"weights.${severity}" must be a number from 0 to 100`)
      }
      config.weights = sanitizeScoreWeights(weights)
    }
  }

  if (raw.rulePacks !== undefined) {
    const packs = raw.rulePacks
    if (!packs || typeof packs !== 'object' || Array.isArray(packs))
      errors.push('"rulePacks" must be an object such as {"enabled": ["iam-am"], "disabled": ["iam-pam"]}')
    else {
      for (const [key, value] of Object.entries(packs as Record<string, unknown>)) {
        if (key !== 'enabled' && key !== 'disabled') {
          errors.push(`"rulePacks" has unknown key "${key}"`)
          continue
        }
        if (!Array.isArray(value)) {
          errors.push(`"rulePacks.${key}" must be an array of pack ids`)
          continue
        }
        for (const id of value) {
          if (!isRulePackId(id)) errors.push(`"rulePacks.${key}" has unknown pack "${String(id)}"`)
          else if (!RULE_PACKS[id].optional) errors.push(`"rulePacks.${key}" cannot list "${id}": it is always on`)
        }
      }
      config.rulePacks = sanitizeRulePacks(packs)
    }
  }

  if (raw.privacy !== undefined) {
    const privacy = raw.privacy
    if (!privacy || typeof privacy !== 'object' || Array.isArray(privacy)) errors.push('"privacy" must be an object')
    else {
      const entries = privacy as Record<string, unknown>
      for (const key of Object.keys(entries)) if (!PRIVACY_KEYS.has(key)) errors.push(`"privacy" has unknown key "${key}"`)
      config.privacy = {}
      if (entries.profile !== undefined) {
        if (!isReportProfile(entries.profile)) errors.push(`"privacy.profile" must be one of ${REPORT_PROFILES.join(', ')}`)
        else config.privacy.profile = entries.profile
      }
      if (entries.internalIdentifiers !== undefined) {
        const ids = entries.internalIdentifiers
        if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string' || id.trim().length < 3))
          errors.push('"privacy.internalIdentifiers" must be an array of strings with at least 3 characters')
        else config.privacy.internalIdentifiers = ids.map((id) => String(id).trim())
      }
    }
  }

  if (raw.suppressions !== undefined) {
    if (!Array.isArray(raw.suppressions)) errors.push('"suppressions" must be an array')
    else {
      config.suppressions = []
      raw.suppressions.forEach((entry, index) => {
        const where = `suppressions[${index}]`
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
          errors.push(`${where} must be an object`)
          return
        }
        const item = entry as Record<string, unknown>
        for (const key of Object.keys(item)) if (!SUPPRESSION_KEYS.has(key)) errors.push(`${where} has unknown key "${key}"`)
        const ruleId = typeof item.ruleId === 'string' ? item.ruleId.toUpperCase() : ''
        if (!ruleId || !isRuleId(ruleId)) errors.push(`${where}.ruleId must be a known rule id`)
        if (typeof item.reason !== 'string' || !item.reason.trim())
          errors.push(`${where}.reason is required: explain why the finding is accepted`)
        for (const key of ['request', 'location'] as const) {
          if (item[key] !== undefined && (typeof item[key] !== 'string' || !String(item[key]).trim()))
            errors.push(`${where}.${key} must be a non-empty string`)
        }
        if (item.expires !== undefined && (typeof item.expires !== 'string' || !isValidDate(item.expires)))
          errors.push(`${where}.expires must be a date such as 2027-01-31`)
        if (ruleId && isRuleId(ruleId) && typeof item.reason === 'string' && item.reason.trim()) {
          config.suppressions!.push({
            ruleId,
            reason: item.reason.trim(),
            ...(typeof item.request === 'string' ? { request: item.request.trim() } : {}),
            ...(typeof item.location === 'string' ? { location: item.location.trim() } : {}),
            ...(typeof item.expires === 'string' ? { expires: item.expires } : {}),
          })
        }
      })
    }
  }

  if (raw.allowlists !== undefined) {
    const parsedAllowlists = parseAllowlists(raw.allowlists)
    errors.push(...parsedAllowlists.errors)
    config.allowlists = parsedAllowlists.entries
  }

  if (raw.extends !== undefined) {
    const files = Array.isArray(raw.extends) ? (raw.extends as unknown[]) : []
    const local = (file: unknown) =>
      typeof file === 'string' && !!file && !/^([a-z][a-z0-9+.-]*:|[\\/])/i.test(file) && !file.split(/[\\/]/).includes('..')
    if (!files.length || files.length > 5 || !files.every(local)) errors.push('"extends" must list up to 5 relative overlay files')
    else config.extends = files as string[]
  }

  if (raw.pinnedRulePacks !== undefined) {
    const pinned = parsePinnedPacks(raw.pinnedRulePacks)
    config.pinnedRulePacks = pinned.pins
    errors.push(...pinned.errors)
  }

  if (raw.customRules !== undefined) {
    const parsedRules = parseCustomRules(raw.customRules)
    if (parsedRules.ok) config.customRules = parsedRules.set
    else errors.push(...parsedRules.errors.map((error) => `customRules: ${error}`))
  }

  if (raw.identityContext !== undefined) {
    const parsedContext = parseIdentityContext(raw.identityContext)
    errors.push(...parsedContext.errors)
    config.identityContext = parsedContext.context
  }

  return { config, errors, ...(migration.from < (raw.policyVersion as number) ? { migratedFrom: migration.from } : {}) }
}

/** A deployment policy file (for the CLI): defaults for everyone and minimums that no project or person can weaken. */
export interface DeploymentPolicy {
  defaults?: ProjectConfig
  /** Also `requiredRules`: rules that no project or person may disable. */
  minimums?: ProjectConfig & { requiredRules?: string[] }
}

export function parseDeploymentPolicy(input: unknown): { policy: DeploymentPolicy; errors: string[] } {
  const migration = migratePolicyDocument(input)
  if (migration.errors.length) return { policy: {}, errors: migration.errors }
  const raw = migration.document
  const errors: string[] = []
  const policy: DeploymentPolicy = {}
  for (const key of Object.keys(raw))
    if (key !== 'policyVersion' && key !== 'defaults' && key !== 'minimums') errors.push(`unknown key "${key}"`)
  for (const section of ['defaults', 'minimums'] as const) {
    if (raw[section] === undefined) continue
    const { requiredRules, ...rest } = (raw[section] && typeof raw[section] === 'object' ? raw[section] : {}) as Record<string, unknown>
    const parsed = parseProjectConfig(
      raw[section] && typeof raw[section] === 'object' && !Array.isArray(raw[section]) ? rest : raw[section]
    )
    errors.push(...parsed.errors.map((error) => `${section}: ${error}`))
    if (parsed.config.suppressions) errors.push(`${section}: suppressions belong in a project config, where they are reviewed and expire`)
    const entry: ProjectConfig & { requiredRules?: string[] } = parsed.config
    if (requiredRules !== undefined) {
      if (section !== 'minimums') errors.push(`${section}: "requiredRules" belongs in "minimums"`)
      else if (!Array.isArray(requiredRules) || requiredRules.some((rule) => typeof rule !== 'string' || !isRuleId(rule.toUpperCase())))
        errors.push('minimums: "requiredRules" must be an array of known rule ids')
      else entry.requiredRules = requiredRules.map((rule) => String(rule).toUpperCase())
    }
    policy[section] = entry
  }
  return { policy, errors }
}
