import { sanitizeAuditOptions, type AuditOptions } from './auditor'
import { resolvePolicy, type PolicyLayer, type PolicyMode } from './policy'
import { readStorage, removeStorage, writeStorage } from './safeStorage'

const STORAGE_KEY = 'postscope:audit-rules'

/** The user's saved rule configuration, or null when they use the deployment defaults. */
export function loadAuditPreferences(): AuditOptions | null {
  const raw = readStorage(STORAGE_KEY)
  if (!raw) return null
  try {
    return sanitizeAuditOptions(JSON.parse(raw))
  } catch {
    removeStorage(STORAGE_KEY)
    return null
  }
}

export function saveAuditPreferences(options: AuditOptions): void {
  writeStorage(STORAGE_KEY, JSON.stringify(sanitizeAuditOptions(options)))
}

export function clearAuditPreferences(): void {
  removeStorage(STORAGE_KEY)
}

/**
 * The audit options in force and what kind of result they give (see `policy.ts`). Preferences replace the deployment
 * defaults; in governed mode the deployment settings are minimums that the preferences cannot weaken, and a result that
 * the preferences changed is a preview.
 */
export function resolveAuditPolicy(
  serverPolicy: AuditOptions,
  userPreferences: AuditOptions | null,
  governed = false,
  requiredRules: readonly string[] = [],
  projectPolicy?: PolicyLayer
): { audit: AuditOptions; mode: PolicyMode; overruled: string[]; governedAudit: AuditOptions } {
  const layers = {
    deployment: serverPolicy,
    ...(projectPolicy ? { project: projectPolicy } : {}),
    ...(governed ? { minimums: { ...serverPolicy, requiredRules } } : {}),
  }
  const resolution = resolvePolicy({
    ...layers,
    ...(userPreferences ? { local: { ...userPreferences, replacesDefaults: true } } : {}),
  })
  return {
    audit: resolution.policy.audit,
    mode: resolution.mode,
    overruled: resolution.overruled,
    // What a governed record is made with: the deployment settings alone, whatever the browser has stored.
    governedAudit: resolvePolicy(layers).policy.audit,
  }
}

export function effectiveAuditOptions(
  serverPolicy: AuditOptions,
  userPreferences: AuditOptions | null,
  governed = false,
  requiredRules: readonly string[] = []
): AuditOptions {
  return resolveAuditPolicy(serverPolicy, userPreferences, governed, requiredRules).audit
}

export function isCustomized(options: AuditOptions): boolean {
  return (options.disabledRules?.length ?? 0) > 0 || Object.keys(options.severityOverrides ?? {}).length > 0 || !!options.rulePacks
}
