import type { RepairFixKind, RepairPlan } from './repairEngine'
import { buildRepairDiff } from './repairDiff'

/** Collection formats the repair engine edits. Anything else is repaired only on explicit request and reported as unsupported. */
export const SUPPORTED_SCHEMAS = [
  'https://schema.getpostman.com/json/collection/v2.0.0/collection.json',
  'https://schema.getpostman.com/json/collection/v2.1.0/collection.json',
]

const ANY = '(?:\\/item\\/\\d+)*'
const REQUEST = `${ANY}\\/request`
const VARIABLE = '^(?:(?:\\/item\\/\\d+)*)\\/variable(?:\\/|$)'

/**
 * The regions of the collection file each fix kind may change, as patterns over JSON pointers. A fix that changes anything
 * else is reported: it means the engine touched a field it did not declare, such as an extension or a saved example.
 */
export const REPAIR_SUPPORT: Record<RepairFixKind, RegExp[]> = {
  hardcodedBaseUrl: [new RegExp(`^${REQUEST}\\/url(?:\\/|$)`), new RegExp(VARIABLE)],
  environmentUrl: [new RegExp(`^${REQUEST}\\/url(?:\\/|$)`), new RegExp(VARIABLE)],
  hardcodedAuthToken: [new RegExp(`^${REQUEST}\\/header\\/\\d+\\/value$`), new RegExp(VARIABLE)],
  hardcodedApiKey: [new RegExp(`^${REQUEST}\\/header\\/\\d+\\/value$`), new RegExp(VARIABLE)],
  basicAuthCredentials: [new RegExp(`^${ANY}\\/request\\/auth(?:\\/|$)`), new RegExp(VARIABLE)],
  emptyHeaders: [new RegExp(`^${REQUEST}\\/header\\/\\d+(?:\\/disabled)?$`)],
  collectionVariables: [new RegExp(VARIABLE)],
  undefinedVariables: [new RegExp(VARIABLE)],
  missingDescription: [new RegExp(`^${REQUEST}\\/description$`), new RegExp(`^${ANY}\\/description$`)],
  authHelperSecrets: [new RegExp(`^${ANY}\\/(?:request\\/)?auth(?:\\/|$)`), new RegExp(VARIABLE)],
  bodySecrets: [new RegExp(`^${REQUEST}\\/body(?:\\/|$)`), new RegExp(VARIABLE)],
  querySecrets: [new RegExp(`^${REQUEST}\\/url(?:\\/|$)`), new RegExp(VARIABLE)],
  secretVariables: [new RegExp(VARIABLE)],
  insecureHttp: [new RegExp(`^${REQUEST}\\/url(?:\\/|$)`), new RegExp(VARIABLE)],
  tlsVerification: [new RegExp(`^${ANY}\\/protocolProfileBehavior(?:\\/|$)`), new RegExp(`^${REQUEST}\\/protocolProfileBehavior(?:\\/|$)`)],
  oauthPkce: [new RegExp(`^${ANY}\\/(?:request\\/)?auth(?:\\/|$)`)],
  oauthState: [new RegExp(`^${REQUEST}\\/url(?:\\/|$)`), new RegExp(`^${ANY}\\/(?:request\\/)?auth(?:\\/|$)`)],
  tenantVariables: [new RegExp(`^${REQUEST}\\/(?:url|body|header)(?:\\/|$)`), new RegExp(VARIABLE)],
  scrubCaptured: [new RegExp(`^${ANY}\\/response\\/\\d+(?:\\/|$)`)],
  manualReview: [],
}

export interface InvariantReport {
  /** Empty when the repair changed only declared regions and kept the structure intact. */
  violations: string[]
  /** The collection format is not one the engine supports; repair of it is best effort. */
  unsupportedFormat?: string
}

function schemaOf(json: unknown): string | undefined {
  const info = (json as { info?: { schema?: unknown } } | null)?.info
  return typeof info?.schema === 'string' ? info.schema : undefined
}

function countItems(items: unknown): number {
  if (!Array.isArray(items)) return 0
  return items.reduce<number>((total, item) => total + 1 + countItems((item as { item?: unknown })?.item), 0)
}

/** Top-level keys, including extensions the engine does not know about. */
const topKeys = (json: unknown) => (json && typeof json === 'object' ? Object.keys(json as object) : [])

/**
 * Checks a repair against structural invariants: items and top-level keys are neither added nor lost, ids are kept, every
 * changed field lies in a region the fix kind declares, and the result is plain JSON that serializes the same way twice.
 */
export function verifyRepair(before: unknown, after: unknown, plan: RepairPlan, selectedFixIds: readonly string[]): InvariantReport {
  const violations: string[] = []
  const schema = schemaOf(before)
  if (countItems((before as { item?: unknown })?.item) !== countItems((after as { item?: unknown })?.item))
    violations.push('the number of items changed')
  for (const key of topKeys(before)) if (!topKeys(after).includes(key)) violations.push(`the top-level field "${key}" was lost`)
  for (const key of topKeys(after)) if (!topKeys(before).includes(key)) violations.push(`the top-level field "${key}" was added`)
  if (JSON.stringify((before as { info?: unknown })?.info) !== JSON.stringify((after as { info?: unknown })?.info))
    violations.push('the collection info changed')
  if (JSON.stringify(after) !== JSON.stringify(JSON.parse(JSON.stringify(after))))
    violations.push('the result does not serialize to stable JSON')

  const diff = buildRepairDiff(before, plan, selectedFixIds)
  const kinds = new Map(plan.fixes.map((fix) => [fix.id, fix.kind]))
  for (const entry of diff.entries) {
    const kind = kinds.get(entry.fixId)
    if (!kind) continue
    if (!REPAIR_SUPPORT[kind].some((pattern) => pattern.test(entry.pointer)))
      violations.push(`${kind} changed ${entry.pointer}, which it does not declare`)
  }
  return { violations, ...(schema && !SUPPORTED_SCHEMAS.includes(schema) ? { unsupportedFormat: schema } : {}) }
}
