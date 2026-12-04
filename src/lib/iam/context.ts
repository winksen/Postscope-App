import { wildcardMatch } from '../allowlists'
import { isValidDate } from '../suppressions'
import { PLATFORM_IDS, type IdentityProfile, type PlatformId } from './types'

/**
 * Identity context a policy author declares when the export alone cannot show it: which platform a host belongs to,
 * and which lifecycle controls run in another collection or workflow. Declarations are added to the automatic signals,
 * never replace them, and every one carries a reason and where it came from so a report can show it.
 *
 * What a declaration changes: it can assign a platform to an endpoint the fingerprints could not place, and it can state
 * that disabling or revoking is handled elsewhere, so a collection that legitimately covers only part of the lifecycle
 * is not reported as having no such control. What it never changes: literal secret checks, transport checks and every
 * other rule. A control declared elsewhere is listed in the coverage summary as unverified.
 */
export const HANDLED_ELSEWHERE = ['disable', 'revoke'] as const
export type HandledElsewhere = (typeof HANDLED_ELSEWHERE)[number]

export interface DeclaredPlatform {
  /** Glob on the request host (`*.corp.example.com`) or on the host variable (`{{idpHost}}`). */
  host: string
  platform: PlatformId
  reason: string
}

export interface DeclaredWorkflow {
  /** Limits the declaration to one platform; omitted means it applies to every platform in the collection. */
  platform?: PlatformId
  /** Controls that another collection or workflow provides. */
  handledElsewhere: HandledElsewhere[]
  /** Where it runs, for the reader: `Leaver collection`, `HR runbook`. */
  where: string
  reason: string
  /** Optional last day (`YYYY-MM-DD`, UTC) the declaration applies. */
  expires?: string
}

export interface IdentityContext {
  platforms?: DeclaredPlatform[]
  workflows?: DeclaredWorkflow[]
}

/** What a declaration did to a result, for the coverage summary. */
export interface DeclaredNote {
  kind: 'platform' | 'workflow'
  text: string
}

export const MAX_DECLARATIONS = 20
const MAX_TEXT = 200
const PLATFORM_KEYS = new Set(['host', 'platform', 'reason'])
const WORKFLOW_KEYS = new Set(['platform', 'handledElsewhere', 'where', 'reason', 'expires'])

const text = (value: unknown, min: number): value is string =>
  typeof value === 'string' && value.trim().length >= min && value.trim().length <= MAX_TEXT

/** Validates the `identityContext` section of a policy document. */
export function parseIdentityContext(input: unknown): { context: IdentityContext; errors: string[] } {
  const errors: string[] = []
  const context: IdentityContext = {}
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { context, errors: ['"identityContext" must be an object'] }
  const raw = input as Record<string, unknown>
  for (const key of Object.keys(raw))
    if (key !== 'platforms' && key !== 'workflows') errors.push(`"identityContext" has unknown key "${key}"`)

  if (raw.platforms !== undefined) {
    if (!Array.isArray(raw.platforms)) errors.push('"identityContext.platforms" must be an array')
    else {
      if (raw.platforms.length > MAX_DECLARATIONS) errors.push(`"identityContext.platforms" has more than ${MAX_DECLARATIONS} entries`)
      context.platforms = []
      raw.platforms.slice(0, MAX_DECLARATIONS).forEach((entry, index) => {
        const where = `identityContext.platforms[${index}]`
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return void errors.push(`${where} must be an object`)
        const item = entry as Record<string, unknown>
        const before = errors.length
        for (const key of Object.keys(item)) if (!PLATFORM_KEYS.has(key)) errors.push(`${where} has unknown key "${key}"`)
        if (!text(item.host, 4) || String(item.host).replace(/\*/g, '').length < 4)
          errors.push(`${where}.host must be a host glob with at least 4 characters besides "*"`)
        else if (/[/\s]/.test(String(item.host))) errors.push(`${where}.host must not contain "/" or spaces`)
        if (!PLATFORM_IDS.includes(item.platform as PlatformId)) errors.push(`${where}.platform must be one of ${PLATFORM_IDS.join(', ')}`)
        if (!text(item.reason, 10)) errors.push(`${where}.reason is required: 10 to ${MAX_TEXT} characters`)
        if (errors.length === before)
          context.platforms!.push({
            host: String(item.host).trim().toLowerCase(),
            platform: item.platform as PlatformId,
            reason: String(item.reason).trim(),
          })
      })
    }
  }

  if (raw.workflows !== undefined) {
    if (!Array.isArray(raw.workflows)) errors.push('"identityContext.workflows" must be an array')
    else {
      if (raw.workflows.length > MAX_DECLARATIONS) errors.push(`"identityContext.workflows" has more than ${MAX_DECLARATIONS} entries`)
      context.workflows = []
      raw.workflows.slice(0, MAX_DECLARATIONS).forEach((entry, index) => {
        const where = `identityContext.workflows[${index}]`
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return void errors.push(`${where} must be an object`)
        const item = entry as Record<string, unknown>
        const before = errors.length
        for (const key of Object.keys(item)) if (!WORKFLOW_KEYS.has(key)) errors.push(`${where} has unknown key "${key}"`)
        if (item.platform !== undefined && !PLATFORM_IDS.includes(item.platform as PlatformId))
          errors.push(`${where}.platform must be one of ${PLATFORM_IDS.join(', ')}`)
        const handled = item.handledElsewhere
        if (
          !Array.isArray(handled) ||
          handled.length === 0 ||
          handled.some((value) => !HANDLED_ELSEWHERE.includes(value as HandledElsewhere))
        )
          errors.push(`${where}.handledElsewhere must list one or more of ${HANDLED_ELSEWHERE.join(', ')}`)
        if (!text(item.where, 3)) errors.push(`${where}.where is required: name the collection or workflow that provides the control`)
        if (!text(item.reason, 10)) errors.push(`${where}.reason is required: 10 to ${MAX_TEXT} characters`)
        if (item.expires !== undefined && (typeof item.expires !== 'string' || !isValidDate(item.expires)))
          errors.push(`${where}.expires must be a date such as 2027-01-31`)
        if (errors.length === before)
          context.workflows!.push({
            ...(item.platform ? { platform: item.platform as PlatformId } : {}),
            handledElsewhere: [...new Set(handled as HandledElsewhere[])],
            where: String(item.where).trim(),
            reason: String(item.reason).trim(),
            ...(typeof item.expires === 'string' ? { expires: item.expires } : {}),
          })
      })
    }
  }
  return { context, errors }
}

/** The platform a host (or host variable) is declared to belong to. */
export function declaredPlatformFor(
  context: IdentityContext | undefined,
  host: string | undefined,
  hostVariable: string | undefined
): DeclaredPlatform | undefined {
  if (!context?.platforms?.length) return undefined
  const subjects = [host, hostVariable ? `{{${hostVariable}}}` : undefined]
    .filter((value): value is string => !!value)
    .map((value) => value.toLowerCase())
  return context.platforms.find((entry) => subjects.some((subject) => wildcardMatch(entry.host, subject)))
}

/** Whether a declaration says `control` is handled elsewhere for `platform`, as of `now`. Records what it relied on. */
export function declaredElsewhere(
  profile: IdentityProfile,
  control: HandledElsewhere,
  platform: string | undefined,
  rule: string
): boolean {
  const now = profile.contextNow ?? new Date()
  const workflow = profile.context?.workflows?.find(
    (entry) =>
      entry.handledElsewhere.includes(control) &&
      (!entry.platform || !platform || entry.platform === platform || platform === 'unspecified') &&
      !(entry.expires && now.getTime() > Date.parse(`${entry.expires}T23:59:59.999Z`))
  )
  if (!workflow) return false
  const note: DeclaredNote = {
    kind: 'workflow',
    text: `${rule} not raised: ${control} is declared as handled in ${workflow.where} (${workflow.reason}); not verified from this export`,
  }
  const notes = (profile.declared ??= [])
  if (!notes.some((existing) => existing.text === note.text)) notes.push(note)
  return true
}
