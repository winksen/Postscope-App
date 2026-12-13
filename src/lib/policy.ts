import { sanitizeAuditOptions, type AuditOptions } from './auditor'
import { OPTIONAL_PACK_IDS, packMode, rulePacksFromModes, type PackMode, type RulePackId, type RulePackSettings } from './rulePacks'
import { isRuleId, RULES } from './rules'
import { DEFAULT_SCORE_WEIGHTS, isSeverity, severityRank, type ScoreWeights, type Severity } from './severity'
import type { ConfigSuppression } from './suppressions'
import type { AllowlistEntry } from './allowlists'
import type { IdentityContext } from './iam/context'
import type { ReportPrivacy } from './reportPrivacy'
import { canonicalJson } from './canonicalJson'

/**
 * One policy model for the browser, the CLI and the server. The same input and the same layers always produce the same
 * effective policy, so the same collection gets the same findings everywhere.
 *
 * Layers, from the weakest to the strongest:
 *
 *   1. deployment   defaults an administrator sets for everyone (AUDIT_* settings, or a deployment policy file for the CLI)
 *   2. project      the project's reviewed policy (`.postscope.json` or the project policy record)
 *   3. local        a person's own preferences (browser rule settings, command line flags)
 *   4. minimums     what an administrator requires: applied last, so no layer can weaken it
 *
 * Per setting:
 *   - disabled rules      added together across layers; a rule listed in `minimums.disabledRules` stays off for everyone
 *   - severity overrides  per rule, the stronger layer wins; a severity in `minimums` is a floor (a layer may raise it,
 *                         never lower it)
 *   - rule packs          per pack, the stronger layer wins; a pack the minimums switch on or off keeps that state
 *   - weights, privacy    the stronger layer wins
 *   - suppressions        only the project layer carries them (they are reviewed and expire)
 *   - allowlists          only the project layer carries them; every entry needs a reason and an expiry
 *
 * A `local` layer marked `replacesDefaults` (the browser rules dialog, which edits a full copy of the defaults) stands in
 * for the deployment and project settings of rules, severities and packs; minimums still apply to it.
 */
export const POLICY_VERSION = 1

export interface PolicyLayer {
  /** Only meaningful in `minimums`: rules that no layer may disable. */
  requiredRules?: readonly string[]
  disabledRules?: readonly string[]
  severityOverrides?: Partial<Record<string, Severity>>
  rulePacks?: RulePackSettings
  weights?: Partial<ScoreWeights>
  privacy?: Partial<ReportPrivacy>
  suppressions?: readonly ConfigSuppression[]
  allowlists?: readonly AllowlistEntry[]
  identityContext?: IdentityContext
}

export interface PolicyLayers {
  deployment?: PolicyLayer
  project?: PolicyLayer
  local?: PolicyLayer & { replacesDefaults?: boolean }
  minimums?: PolicyLayer
}

export interface EffectivePolicy {
  policyVersion: number
  audit: AuditOptions
  weights: ScoreWeights
  privacy?: Partial<ReportPrivacy>
}

/**
 * `open`: no minimums are configured, so every layer is a preference. `governed`: minimums apply and nothing local
 * changed the result. `preview`: minimums apply and a local layer (browser storage, command line flags) changed the
 * result; it is for the person's own experiments and is never recorded as the governed result.
 */
export type PolicyMode = 'open' | 'governed' | 'preview'

export interface PolicyResolution {
  mode: PolicyMode
  policy: EffectivePolicy
  /** Settings from a weaker layer that a minimum overrode, in words for the person who set them. */
  overruled: string[]
}

/**
 * Severity settings of a layer as written. `sanitizeAuditOptions` drops a value equal to the rule's default, which is right
 * for the final result but would lose a minimum, or a stronger layer restoring the default.
 */
const statedSeverities = (layer?: PolicyLayer): Array<[string, Severity]> =>
  (Object.entries(layer?.severityOverrides ?? {}) as Array<[string, unknown]>).filter(
    (entry): entry is [string, Severity] => isRuleId(entry[0]) && isSeverity(entry[1])
  )

const hasSettings = (layer?: PolicyLayer): boolean => {
  const settings = asSettings(layer)
  return !!(
    settings.disabledRules?.length ||
    statedSeverities(layer).length ||
    settings.rulePacks ||
    sanitizeAuditOptions({ disabledRules: layer?.requiredRules }).disabledRules?.length
  )
}

const asSettings = (layer?: PolicyLayer) =>
  sanitizeAuditOptions({ disabledRules: layer?.disabledRules, severityOverrides: layer?.severityOverrides, rulePacks: layer?.rulePacks })

export function resolvePolicy(layers: PolicyLayers): PolicyResolution {
  const overruled: string[] = []
  const { deployment, project, local, minimums } = layers
  const replace = !!local?.replacesDefaults
  const ordered = (replace ? [local] : [deployment, project, local]).filter((layer): layer is PolicyLayer => !!layer)

  const disabled = new Set<string>()
  const severities: Record<string, Severity> = {}
  const packModes: Partial<Record<RulePackId, PackMode>> = {}
  for (const layer of ordered) {
    const settings = asSettings(layer)
    for (const rule of settings.disabledRules ?? []) disabled.add(rule)
    Object.assign(severities, Object.fromEntries(statedSeverities(layer)))
    for (const id of OPTIONAL_PACK_IDS) {
      const mode = packMode(settings.rulePacks, id)
      if (mode !== 'auto') packModes[id] = mode
    }
  }
  // A local layer that replaces the defaults also replaces the rules they disabled.
  if (replace) for (const rule of asSettings(local).disabledRules ?? []) disabled.add(rule)

  const floor = asSettings(minimums)
  for (const rule of floor.disabledRules ?? []) disabled.add(rule)
  for (const rule of sanitizeAuditOptions({ disabledRules: minimums?.requiredRules }).disabledRules ?? []) {
    if (!disabled.has(rule) || floor.disabledRules?.includes(rule)) continue
    disabled.delete(rule)
    overruled.push(`${rule} stays on: the deployment requires it`)
  }
  for (const [rule, required] of statedSeverities(minimums)) {
    const chosen = severities[rule]
    if (chosen && severityRank(chosen) > severityRank(required)) {
      overruled.push(`${rule} stays at ${required}: the deployment does not allow a lower severity than that`)
    }
    // A floor: it raises what is weaker and never lowers what is already stronger.
    const effective = chosen ?? (isRuleId(rule) ? RULES[rule].severity : required)
    if (severityRank(effective) > severityRank(required)) severities[rule] = required
  }
  for (const id of OPTIONAL_PACK_IDS) {
    const required = packMode(floor.rulePacks, id)
    if (required === 'auto') continue
    if (packModes[id] && packModes[id] !== required) overruled.push(`pack ${id} stays ${required}: the deployment requires it`)
    packModes[id] = required
  }

  const audit = sanitizeAuditOptions({
    disabledRules: [...disabled],
    severityOverrides: severities,
    rulePacks: rulePacksFromModes(packModes),
  })
  const suppressions = project?.suppressions
  const allowlists = project?.allowlists
  const identityContext = project?.identityContext
  const weights = { ...DEFAULT_SCORE_WEIGHTS, ...deployment?.weights, ...project?.weights, ...local?.weights, ...minimums?.weights }
  const privacy = { ...deployment?.privacy, ...project?.privacy, ...local?.privacy, ...minimums?.privacy }
  const governed = hasSettings(minimums)
  const preview = governed && !!local && canonicalJson(audit) !== canonicalJson(resolvePolicy({ ...layers, local: undefined }).policy.audit)
  return {
    mode: governed ? (preview ? 'preview' : 'governed') : 'open',
    policy: {
      policyVersion: POLICY_VERSION,
      audit: {
        ...audit,
        ...(suppressions ? { suppressions } : {}),
        ...(allowlists ? { allowlists } : {}),
        ...(identityContext ? { identityContext } : {}),
      },
      weights,
      ...(Object.keys(privacy).length ? { privacy } : {}),
    },
    overruled,
  }
}

/** Steps that bring an older policy document up to the next version. Add one entry per version bump. */
export type PolicyMigration = (document: Record<string, unknown>) => Record<string, unknown>
export const POLICY_MIGRATIONS: Record<number, PolicyMigration> = {
  // Version 0 is a `.postscope.json` written before policies were versioned. The settings are the same; only the stamp is new.
  0: (document) => document,
}

export interface PolicyMigrationResult {
  document: Record<string, unknown>
  /** The version the document declared (0 when it had none). */
  from: number
  errors: string[]
}

/** Brings a policy document to `POLICY_VERSION`. A version this PostScope does not know, or a broken step, is an error. */
export function migratePolicyDocument(
  input: unknown,
  migrations: Record<number, PolicyMigration> = POLICY_MIGRATIONS,
  target = POLICY_VERSION
): PolicyMigrationResult {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    return { document: {}, from: 0, errors: ['the config must be a JSON object'] }
  let document = { ...(input as Record<string, unknown>) }
  const declared = document.policyVersion
  if (declared !== undefined && (typeof declared !== 'number' || !Number.isInteger(declared) || declared < 0))
    return { document, from: 0, errors: ['"policyVersion" must be a whole number such as 1'] }
  const from = typeof declared === 'number' ? declared : 0
  if (from > target)
    return {
      document,
      from,
      errors: [`"policyVersion" ${from} is newer than this PostScope understands (${target}). Update PostScope or lower the version.`],
    }
  for (let version = from; version < target; version += 1) {
    const step = migrations[version]
    if (!step) return { document, from, errors: [`no migration from policy version ${version} to ${version + 1}`] }
    try {
      document = step(document)
    } catch (error) {
      return {
        document,
        from,
        errors: [`migrating from policy version ${version} failed: ${error instanceof Error ? error.message : String(error)}`],
      }
    }
  }
  document.policyVersion = target
  return { document, from, errors: [] }
}
