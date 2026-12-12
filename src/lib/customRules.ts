import type { ParsedCollection, ParsedRequest } from './parser'
import { isSeverity, type Severity } from './severity'

/**
 * Declarative team rules (V0.5.32). A rule is data, never code: it names a value to look at (a selector from a closed
 * list), one condition on it (an operation from a closed list) and the single action `report`. There is no scripting,
 * no file access and no network access in the vocabulary, so a rule cannot do anything but say "this request matches".
 * Everything is checked before a rule is accepted: unknown keys, selectors, operations and actions are errors, patterns
 * must pass `checkPattern`, and the evaluator is bounded (see `EVALUATION_LIMITS`).
 */
export const CUSTOM_RULE_VERSION = 1

export const CUSTOM_RULE_LIMITS = {
  rules: 50,
  id: 48,
  text: 400,
  values: 30,
  value: 200,
  pattern: 200,
  nameChars: 80,
} as const

export const EVALUATION_LIMITS = {
  /** Characters of any value that are looked at; the rest is ignored. */
  inputChars: 1_000,
  /** Findings reported per rule. */
  findingsPerRule: 200,
  /** Checks (request by rule) in one evaluation. */
  steps: 200_000,
} as const

export const CUSTOM_ACTIONS = ['report'] as const

/** What a rule can look at. Names after a colon (`header:Name`) are matched case-insensitively for headers and queries. */
export const SELECTOR_KINDS = [
  'request.name',
  'request.method',
  'request.url',
  'request.host',
  'request.path',
  'request.folder',
  'request.description',
  'request.auth',
  'request.body',
  'request.header',
  'request.query',
  'collection.name',
  'collection.variable',
] as const
export type SelectorKind = (typeof SELECTOR_KINDS)[number]
const NAMED_SELECTORS = new Set<string>(['request.header', 'request.query', 'collection.variable'])

export const OPERATIONS = [
  'present',
  'absent',
  'equals',
  'notEquals',
  'oneOf',
  'noneOf',
  'matches',
  'notMatches',
  'minLength',
  'maxLength',
] as const
export type Operation = (typeof OPERATIONS)[number]
const VALUE_LIST_OPS = new Set<string>(['oneOf', 'noneOf'])
const PATTERN_OPS = new Set<string>(['matches', 'notMatches'])
const NUMBER_OPS = new Set<string>(['minLength', 'maxLength'])
const STRING_OPS = new Set<string>(['equals', 'notEquals'])

export interface CustomRuleCheck {
  selector: SelectorKind
  /** Header, query parameter or variable name, for the selectors that take one. */
  name?: string
  op: Operation
  value?: string | number | string[]
}

export interface CustomRule {
  id: string
  title: string
  description: string
  recommendation: string
  severity: Severity
  /** `report` is the only action there is. */
  action: 'report'
  enabled: boolean
  /** Limits the rule to some requests. Both are optional and both must hold. */
  where?: { methods?: string[]; folder?: string }
  check: CustomRuleCheck
}

export interface CustomRuleSet {
  version: typeof CUSTOM_RULE_VERSION
  rules: CustomRule[]
}

export interface CustomFinding {
  ruleId: string
  severity: Severity
  title: string
  description: string
  recommendation: string
  affected: string[]
  /** Where it was seen. Never the value itself. */
  evidence: Array<{ requestId?: string; location: string }>
}

const RULE_KEYS = new Set(['id', 'title', 'description', 'recommendation', 'severity', 'action', 'enabled', 'where', 'check'])
const CHECK_KEYS = new Set(['selector', 'name', 'op', 'value'])
const WHERE_KEYS = new Set(['methods', 'folder'])
const SET_KEYS = new Set(['version', 'rules'])
const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'])
const ID_PATTERN = /^CUSTOM_[A-Z][A-Z0-9_]{2,40}$/
/** Control characters other than tab, line feed and carriage return. */
const CONTROL = {
  test(value: string): boolean {
    for (let i = 0; i < value.length; i += 1) {
      const code = value.charCodeAt(i)
      if ((code < 32 && code !== 9 && code !== 10 && code !== 13) || code === 127) return true
    }
    return false
  },
}
const NAME_PATTERN = /^[A-Za-z0-9_.:-]{1,80}$/

/**
 * Patterns are a restricted form of regular expression. Refused: lookarounds and other `(?` groups except `(?:`,
 * backreferences, a quantified group (`(a+)+`, `(a|b)*`, `(ab){2,}`), more than three unbounded repeats, and counted
 * repeats above 100. What is left cannot backtrack catastrophically on the bounded input the evaluator gives it.
 */
export function checkPattern(pattern: unknown): string | undefined {
  if (typeof pattern !== 'string') return 'must be a string'
  if (pattern.length === 0 || pattern.length > CUSTOM_RULE_LIMITS.pattern) return `must be 1 to ${CUSTOM_RULE_LIMITS.pattern} characters`
  if (CONTROL.test(pattern)) return 'must not contain control characters'
  let unbounded = 0
  let escaped = false
  let inClass = false
  const groupHasRepeat: boolean[] = []
  for (let i = 0; i < pattern.length; i += 1) {
    const char = pattern[i]
    if (escaped) {
      escaped = false
      if (/[1-9kK]/.test(char) && !inClass) return 'must not use backreferences'
      continue
    }
    if (char === '\\') {
      escaped = true
      continue
    }
    if (inClass) {
      if (char === ']') inClass = false
      continue
    }
    if (char === '[') {
      inClass = true
      continue
    }
    if (char === '(') {
      if (pattern[i + 1] === '?' && pattern[i + 2] !== ':') return 'must not use lookarounds, named groups or flags'
      groupHasRepeat.push(false)
      continue
    }
    const quantifier = char === '*' || char === '+' || char === '{' || char === '?'
    if (char === ')') {
      const repeats = groupHasRepeat.pop() ?? false
      const next = pattern[i + 1]
      if (next === '*' || next === '+' || next === '{') return 'must not repeat a group'
      if (next === '?' && repeats) return 'must not repeat a group that repeats'
      if (repeats && groupHasRepeat.length) groupHasRepeat[groupHasRepeat.length - 1] = true
      continue
    }
    if (quantifier) {
      if (char === '{') {
        const counted = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(i))
        if (!counted) continue
        if (counted[1].length > 3 || counted[2]?.length > 3 || Number(counted[1]) > 100 || Number(counted[2] || 0) > 100)
          return 'must not repeat more than 100 times'
        if (counted[2] === '') unbounded += 1
      } else if (char !== '?' || !/[*+?}]/.test(pattern[i - 1] ?? '')) {
        if (char !== '?') unbounded += 1
      }
      if (groupHasRepeat.length && char !== '?') groupHasRepeat[groupHasRepeat.length - 1] = true
    }
  }
  if (escaped || inClass || groupHasRepeat.length) return 'is not a complete pattern'
  if (unbounded > 3) return 'must not have more than three unbounded repeats'
  try {
    new RegExp(pattern, 'i')
  } catch {
    return 'is not a valid pattern'
  }
  return undefined
}

function text(raw: Record<string, unknown>, key: string, where: string, errors: string[], max: number = CUSTOM_RULE_LIMITS.text): string {
  const value = raw[key]
  if (typeof value !== 'string' || value.trim().length === 0) errors.push(`${where}.${key} must be a non-empty string`)
  else if (value.length > max) errors.push(`${where}.${key} is longer than ${max} characters`)
  else if (CONTROL.test(value)) errors.push(`${where}.${key} must not contain control characters`)
  else return value.trim()
  return ''
}

function parseCheck(input: unknown, where: string, errors: string[]): CustomRuleCheck | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    errors.push(`${where} must be an object`)
    return undefined
  }
  const raw = input as Record<string, unknown>
  for (const key of Object.keys(raw)) if (!CHECK_KEYS.has(key)) errors.push(`${where} has unknown key "${key}"`)
  const before = errors.length
  const selector = raw.selector
  if (typeof selector !== 'string' || !(SELECTOR_KINDS as readonly string[]).includes(selector)) {
    errors.push(`${where}.selector is not a known selector (${SELECTOR_KINDS.join(', ')})`)
  }
  const op = raw.op
  if (typeof op !== 'string' || !(OPERATIONS as readonly string[]).includes(op))
    errors.push(`${where}.op is not a known operation (${OPERATIONS.join(', ')})`)
  if (errors.length > before) return undefined
  const kind = selector as SelectorKind
  const operation = op as Operation
  const check: CustomRuleCheck = { selector: kind, op: operation }

  if (NAMED_SELECTORS.has(kind)) {
    if (typeof raw.name !== 'string' || !NAME_PATTERN.test(raw.name))
      errors.push(`${where}.name is required for ${kind} (letters, digits and _ . : -, up to 80)`)
    else check.name = raw.name
  } else if (raw.name !== undefined) errors.push(`${where}.name is only for header, query and variable selectors`)

  const value = raw.value
  if (operation === 'present' || operation === 'absent') {
    if (value !== undefined) errors.push(`${where}.value is not used by "${operation}"`)
  } else if (STRING_OPS.has(operation)) {
    if (typeof value !== 'string' || value.length > CUSTOM_RULE_LIMITS.value)
      errors.push(`${where}.value must be a string of up to ${CUSTOM_RULE_LIMITS.value} characters`)
    else check.value = value
  } else if (VALUE_LIST_OPS.has(operation)) {
    if (
      !Array.isArray(value) ||
      value.length === 0 ||
      value.length > CUSTOM_RULE_LIMITS.values ||
      value.some((item) => typeof item !== 'string' || item.length > CUSTOM_RULE_LIMITS.value)
    )
      errors.push(`${where}.value must be a list of 1 to ${CUSTOM_RULE_LIMITS.values} strings`)
    else check.value = [...value] as string[]
  } else if (PATTERN_OPS.has(operation)) {
    const problem = checkPattern(value)
    if (problem) errors.push(`${where}.value ${problem}`)
    else check.value = value as string
  } else if (NUMBER_OPS.has(operation)) {
    if (!Number.isInteger(value) || (value as number) < 0 || (value as number) > 10_000)
      errors.push(`${where}.value must be a whole number from 0 to 10000`)
    else check.value = value as number
  }
  return check
}

/** Validates an untrusted rule set. Nothing is accepted partially: any error means no rule from the set is used. */
export function parseCustomRules(input: unknown): { ok: true; set: CustomRuleSet } | { ok: false; errors: string[] } {
  const errors: string[] = []
  const wrapped = Array.isArray(input) ? { version: CUSTOM_RULE_VERSION, rules: input } : input
  if (!wrapped || typeof wrapped !== 'object') return { ok: false, errors: ['custom rules must be an object with "version" and "rules"'] }
  const root = wrapped as Record<string, unknown>
  for (const key of Object.keys(root)) if (!SET_KEYS.has(key)) errors.push(`unknown key "${key}"`)
  if (root.version !== CUSTOM_RULE_VERSION) errors.push(`"version" must be ${CUSTOM_RULE_VERSION}`)
  if (!Array.isArray(root.rules)) errors.push('"rules" must be an array')
  else if (root.rules.length > CUSTOM_RULE_LIMITS.rules) errors.push(`at most ${CUSTOM_RULE_LIMITS.rules} custom rules are allowed`)
  if (errors.length) return { ok: false, errors }

  const rules: CustomRule[] = []
  const seen = new Set<string>()
  ;(root.rules as unknown[]).forEach((entry, index) => {
    const where = `rules[${index}]`
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      errors.push(`${where} must be an object`)
      return
    }
    const raw = entry as Record<string, unknown>
    for (const key of Object.keys(raw)) if (!RULE_KEYS.has(key)) errors.push(`${where} has unknown key "${key}"`)
    const id = typeof raw.id === 'string' ? raw.id : ''
    if (!ID_PATTERN.test(id) || id.length > CUSTOM_RULE_LIMITS.id)
      errors.push(`${where}.id must look like CUSTOM_NAME (capitals, digits and underscores)`)
    else if (seen.has(id)) errors.push(`${where}.id "${id}" is used twice`)
    seen.add(id)
    const title = text(raw, 'title', where, errors, 120)
    const description = text(raw, 'description', where, errors)
    const recommendation = text(raw, 'recommendation', where, errors)
    if (!isSeverity(raw.severity)) errors.push(`${where}.severity must be one of critical, warning, info`)
    if (raw.action !== 'report')
      errors.push(`${where}.action must be "report"; there is no other action (${String(raw.action).slice(0, 30)} is not allowed)`)
    if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') errors.push(`${where}.enabled must be true or false`)

    let filter: CustomRule['where']
    if (raw.where !== undefined) {
      if (!raw.where || typeof raw.where !== 'object' || Array.isArray(raw.where)) errors.push(`${where}.where must be an object`)
      else {
        const w = raw.where as Record<string, unknown>
        for (const key of Object.keys(w)) if (!WHERE_KEYS.has(key)) errors.push(`${where}.where has unknown key "${key}"`)
        filter = {}
        if (w.methods !== undefined) {
          if (
            !Array.isArray(w.methods) ||
            w.methods.length === 0 ||
            w.methods.some((m) => typeof m !== 'string' || !METHODS.has(m.toUpperCase()))
          )
            errors.push(`${where}.where.methods must list HTTP methods (${[...METHODS].join(', ')})`)
          else filter.methods = [...new Set((w.methods as string[]).map((m) => m.toUpperCase()))]
        }
        if (w.folder !== undefined) {
          if (typeof w.folder !== 'string' || w.folder.length === 0 || w.folder.length > CUSTOM_RULE_LIMITS.value || CONTROL.test(w.folder))
            errors.push(`${where}.where.folder must be a folder name or path (use / between folders)`)
          else filter.folder = w.folder
        }
      }
    }
    const check = parseCheck(raw.check, `${where}.check`, errors)
    if (check && isSeverity(raw.severity))
      rules.push({
        id,
        title,
        description,
        recommendation,
        severity: raw.severity,
        action: 'report',
        enabled: raw.enabled !== false,
        ...(filter && Object.keys(filter).length ? { where: filter } : {}),
        check,
      })
  })
  if (errors.length) return { ok: false, errors }
  return { ok: true, set: { version: CUSTOM_RULE_VERSION, rules } }
}

function clip(value: string): string {
  return value.length > EVALUATION_LIMITS.inputChars ? value.slice(0, EVALUATION_LIMITS.inputChars) : value
}

function hostOf(url: string): string {
  const match = /^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:[^/@?#]*@)?([^/:?#]*)/i.exec(url.trim())
  return (match?.[1] ?? '').toLowerCase()
}

function pathOf(url: string): string {
  const path = url.split(/[?#]/)[0].replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, '')
  return path.startsWith('/') ? path : `/${path}`
}

function queryOf(url: string, name: string): string | undefined {
  const query = url.split('?')[1]?.split('#')[0] ?? ''
  for (const pair of query.split('&')) {
    const [key, ...rest] = pair.split('=')
    let decoded = key
    try {
      decoded = decodeURIComponent(key)
    } catch {
      // keep the raw key
    }
    if (decoded.toLowerCase() === name.toLowerCase()) return rest.join('=')
  }
  return undefined
}

/** The selected value for one request, or `undefined` when it is not there. Always a string of bounded length. */
export function selectValue(
  selector: SelectorKind,
  name: string | undefined,
  request: ParsedRequest | undefined,
  parsed: ParsedCollection
): string | undefined {
  if (selector === 'collection.name') return clip(parsed.name ?? '')
  if (selector === 'collection.variable') return (parsed.collectionVariables ?? []).find((v) => v.key === name)?.value
  if (!request) return undefined
  switch (selector) {
    case 'request.name':
      return clip(request.name)
    case 'request.method':
      return request.method.toUpperCase()
    case 'request.url':
      return clip(request.url)
    case 'request.host':
      return hostOf(request.url)
    case 'request.path':
      return clip(pathOf(request.url))
    case 'request.folder':
      return request.folderPath.join('/')
    case 'request.description': {
      const entry = (parsed.descriptions ?? []).find((d) => d.kind === 'request' && d.requestId === request.id)
      return entry ? clip(entry.text) : undefined
    }
    case 'request.auth':
      return request.auth
    case 'request.body':
      return request.bodyRaw !== undefined && request.bodyRaw !== '' ? clip(request.bodyRaw) : undefined
    case 'request.header': {
      const header = request.headers.find((h) => h.key.trim().toLowerCase() === (name ?? '').toLowerCase())
      return header ? clip(header.value) : undefined
    }
    case 'request.query': {
      const found = queryOf(request.url, name ?? '')
      return found === undefined ? undefined : clip(found)
    }
    default:
      return undefined
  }
}

/** Does the value satisfy the check? A violation is what a rule reports. */
export function satisfies(check: CustomRuleCheck, value: string | undefined): boolean {
  const compare = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()
  switch (check.op) {
    case 'present':
      return value !== undefined
    case 'absent':
      return value === undefined
    case 'equals':
      return value !== undefined && compare(value, check.value as string)
    case 'notEquals':
      return value === undefined || !compare(value, check.value as string)
    case 'oneOf':
      return value !== undefined && (check.value as string[]).some((item) => compare(item, value))
    case 'noneOf':
      return value === undefined || !(check.value as string[]).some((item) => compare(item, value))
    case 'matches':
      return value !== undefined && new RegExp(check.value as string, 'i').test(value)
    case 'notMatches':
      return value === undefined || !new RegExp(check.value as string, 'i').test(value)
    case 'minLength':
      return value !== undefined && value.length >= (check.value as number)
    case 'maxLength':
      return value === undefined || value.length <= (check.value as number)
  }
}

/** Whether a rule looks at this request at all. */
export function inScope(rule: CustomRule, request: ParsedRequest): boolean {
  if (rule.where?.methods && !rule.where.methods.includes(request.method.toUpperCase())) return false
  return !rule.where?.folder || folderMatches(request, rule.where.folder)
}

function folderMatches(request: ParsedRequest, folder: string): boolean {
  const path = request.folderPath.join('/').toLowerCase()
  const wanted = folder.replace(/^\/+|\/+$/g, '').toLowerCase()
  return path === wanted || path.startsWith(`${wanted}/`)
}

function describe(check: CustomRuleCheck): string {
  const subject = check.name ? `${check.selector} ${check.name}` : check.selector
  return `${subject} ${check.op}`
}

/**
 * Runs the enabled rules over a collection. A rule reports each request whose selected value does not satisfy its
 * check (collection level selectors are checked once). The result holds locations only, never the values, and the
 * work is bounded by `EVALUATION_LIMITS`; if the step budget runs out, the rest is skipped and `truncated` says so.
 */
export function evaluateCustomRules(
  parsed: ParsedCollection,
  rules: readonly CustomRule[]
): { findings: CustomFinding[]; truncated: boolean } {
  const findings: CustomFinding[] = []
  let steps = 0
  let truncated = false
  for (const rule of rules) {
    if (!rule.enabled) continue
    const collectionLevel = rule.check.selector.startsWith('collection.')
    const affected: string[] = []
    const evidence: CustomFinding['evidence'] = []
    const candidates: Array<ParsedRequest | undefined> = collectionLevel ? [undefined] : parsed.requests
    for (const request of candidates) {
      steps += 1
      if (steps > EVALUATION_LIMITS.steps) {
        truncated = true
        break
      }
      if (request && !inScope(rule, request)) continue
      if (satisfies(rule.check, selectValue(rule.check.selector, rule.check.name, request, parsed))) continue
      if (affected.length >= EVALUATION_LIMITS.findingsPerRule) {
        truncated = true
        break
      }
      if (request) affected.push(request.id)
      evidence.push({ ...(request ? { requestId: request.id } : {}), location: describe(rule.check) })
    }
    if (evidence.length)
      findings.push({
        ruleId: rule.id,
        severity: rule.severity,
        title: rule.title,
        description: rule.description,
        recommendation: rule.recommendation,
        affected,
        evidence,
      })
    if (truncated && steps > EVALUATION_LIMITS.steps) break
  }
  return { findings, truncated }
}
