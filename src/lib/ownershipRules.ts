import { parseOwner, type FindingOwner } from './findingOwner'

/**
 * Ordered, previewable ownership patterns over nonsecret source paths. A path is the collection name, the folders and
 * the request name. Precedence is deterministic and never depends on list order: an explicit priority wins, then the
 * rule that constrains more parts, then the one with more literal characters. A tie between different owners is
 * reported as ambiguous and assigns nobody.
 */
export interface OwnershipRule {
  id: string
  collection?: string
  /** Matched against the folders joined with `/`; use `*` for any depth. */
  folder?: string
  request?: string
  owner: FindingOwner
  priority?: number
}

export type OwnershipOutcome =
  | { kind: 'matched'; rule: string; owner: FindingOwner; considered: string[] }
  | { kind: 'ambiguous'; rules: string[]; owners: FindingOwner[] }
  | { kind: 'unmatched' }

export const MAX_RULES = 200
const validPattern = (value: string) => value.length >= 1 && value.length <= 200 && ![...value].some((char) => char.charCodeAt(0) < 32)

function glob(pattern: string, text: string): boolean {
  const escaped = pattern
    .toLowerCase()
    .split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*')
  return new RegExp(`^${escaped}$`).test(text.toLowerCase())
}

const literal = (pattern: string | undefined) => (pattern ? pattern.replace(/\*/g, '').length : 0)

/** Validates a list of rules from a client. Throws a message that names the first problem. */
export function parseOwnershipRules(input: unknown): OwnershipRule[] {
  if (!Array.isArray(input)) throw new Error('rules must be a list.')
  if (input.length > MAX_RULES) throw new Error(`At most ${MAX_RULES} rules are allowed.`)
  const seen = new Set<string>()
  return input.map((item, index) => {
    const raw = item as Record<string, unknown> | null
    const at = `rules[${index}]`
    if (!raw || typeof raw !== 'object') throw new Error(`${at} must be an object.`)
    const id = typeof raw.id === 'string' ? raw.id.trim() : ''
    if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(id)) throw new Error(`${at}.id must be a short lowercase slug.`)
    if (seen.has(id)) throw new Error(`${at}.id "${id}" is used twice.`)
    seen.add(id)
    const rule: OwnershipRule = { id, owner: undefined as unknown as FindingOwner }
    for (const key of ['collection', 'folder', 'request'] as const) {
      const value = raw[key]
      if (value === undefined) continue
      if (typeof value !== 'string' || !validPattern(value)) throw new Error(`${at}.${key} must be a pattern of 1 to 200 characters.`)
      rule[key] = value
    }
    if (!rule.collection && !rule.folder && !rule.request) throw new Error(`${at} needs at least one of collection, folder or request.`)
    if (raw.priority !== undefined) {
      if (!Number.isInteger(raw.priority) || (raw.priority as number) < -100 || (raw.priority as number) > 100)
        throw new Error(`${at}.priority must be a whole number from -100 to 100.`)
      rule.priority = raw.priority as number
    }
    const owner = parseOwner(raw.owner)
    if (!owner) throw new Error(`${at}.owner is required.`)
    rule.owner = owner
    return rule
  })
}

/** Whether a rule applies to a path: [collection, ...folders, request]. */
export function ruleApplies(rule: OwnershipRule, path: readonly string[]): boolean {
  if (path.length < 2) return false
  const folders = path.slice(1, -1).join('/')
  return (
    (rule.collection === undefined || glob(rule.collection, path[0])) &&
    (rule.folder === undefined || glob(rule.folder, folders)) &&
    (rule.request === undefined || glob(rule.request, path[path.length - 1]))
  )
}

const sameOwner = (a: FindingOwner, b: FindingOwner) => JSON.stringify(a) === JSON.stringify(b)

function rank(rule: OwnershipRule): [number, number, number] {
  const parts = [rule.collection, rule.folder, rule.request].filter((value) => value !== undefined).length
  return [rule.priority ?? 0, parts, literal(rule.collection) + literal(rule.folder) + literal(rule.request)]
}

const compare = (a: [number, number, number], b: [number, number, number]) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]

export function resolveOwner(rules: readonly OwnershipRule[], path: readonly string[] | undefined): OwnershipOutcome {
  if (!path) return { kind: 'unmatched' }
  const hits = rules.filter((rule) => ruleApplies(rule, path))
  if (hits.length === 0) return { kind: 'unmatched' }
  const ranked = hits.map((rule) => ({ rule, key: rank(rule) })).sort((a, b) => compare(b.key, a.key))
  const best = ranked[0]
  const tied = ranked.filter((item) => compare(item.key, best.key) === 0)
  if (tied.some((item) => !sameOwner(item.rule.owner, best.rule.owner)))
    return { kind: 'ambiguous', rules: tied.map((item) => item.rule.id), owners: tied.map((item) => item.rule.owner) }
  return { kind: 'matched', rule: best.rule.id, owner: best.rule.owner, considered: ranked.map((item) => item.rule.id) }
}

export interface PreviewItem {
  workflowId: string
  path?: readonly string[]
  current?: FindingOwner
  currentSource?: 'manual' | 'rule'
}

export interface PreviewChange {
  workflowId: string
  from?: FindingOwner
  to: FindingOwner
  rule: string
}

export interface OwnershipPreview {
  changes: PreviewChange[]
  /** Owners that stay because a person assigned them. A rule never overrides a manual assignment. */
  keptManual: number
  unchanged: number
  unmatched: string[]
  ambiguous: Array<{ workflowId: string; rules: string[] }>
}

export function previewOwnership(rules: readonly OwnershipRule[], items: readonly PreviewItem[]): OwnershipPreview {
  const preview: OwnershipPreview = { changes: [], keptManual: 0, unchanged: 0, unmatched: [], ambiguous: [] }
  for (const item of items) {
    const outcome = resolveOwner(rules, item.path)
    if (outcome.kind === 'unmatched') {
      preview.unmatched.push(item.workflowId)
      continue
    }
    if (outcome.kind === 'ambiguous') {
      preview.ambiguous.push({ workflowId: item.workflowId, rules: outcome.rules })
      continue
    }
    if (item.current && item.currentSource === 'manual') {
      preview.keptManual += 1
      continue
    }
    if (item.current && sameOwner(item.current, outcome.owner)) preview.unchanged += 1
    else preview.changes.push({ workflowId: item.workflowId, from: item.current, to: outcome.owner, rule: outcome.rule })
  }
  return preview
}
