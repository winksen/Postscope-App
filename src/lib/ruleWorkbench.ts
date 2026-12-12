import { evaluateCustomRules, inScope, satisfies, selectValue, type CustomRule, type CustomRuleSet } from './customRules'
import { parseCollection, type ParsedCollection } from './parser'

/**
 * Local preview of declarative rules (V0.5.33). A draft is evaluated against synthetic examples and against a
 * collection the author loaded. Nothing here saves, publishes or sends a rule anywhere.
 */
export const WORKBENCH_LIMITS = { examples: 60, textChars: 200_000, matchesShown: 50, deadlineMs: 3_000 } as const

export interface RuleExample {
  /** Rule the example is about. */
  rule: string
  name: string
  /** `report`: the rule must flag it (positive). `pass`: it must not (the false-positive check). */
  expect: 'report' | 'pass'
  method?: string
  url?: string
  folder?: string
  description?: string
  headers?: Record<string, string>
  body?: string
  auth?: string
}

const EXAMPLE_KEYS = new Set(['rule', 'name', 'expect', 'method', 'url', 'folder', 'description', 'headers', 'body', 'auth'])
const TEXT_KEYS = ['method', 'url', 'folder', 'description', 'body', 'auth'] as const

export function parseExamples(input: unknown): { ok: true; examples: RuleExample[] } | { ok: false; errors: string[] } {
  if (!Array.isArray(input)) return { ok: false, errors: ['examples must be a list'] }
  if (input.length > WORKBENCH_LIMITS.examples) return { ok: false, errors: [`at most ${WORKBENCH_LIMITS.examples} examples`] }
  const errors: string[] = []
  input.forEach((entry: unknown, index) => {
    const where = `examples[${index}]`
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      errors.push(`${where} must be an object`)
      return
    }
    const raw = entry as Record<string, unknown>
    for (const key of Object.keys(raw)) if (!EXAMPLE_KEYS.has(key)) errors.push(`${where} has unknown key "${key}"`)
    if (typeof raw.rule !== 'string' || !raw.rule) errors.push(`${where}.rule must name a rule id`)
    if (typeof raw.name !== 'string' || !raw.name) errors.push(`${where}.name must be a non-empty string`)
    if (raw.expect !== 'report' && raw.expect !== 'pass') errors.push(`${where}.expect must be "report" or "pass"`)
    for (const key of TEXT_KEYS) if (raw[key] !== undefined && typeof raw[key] !== 'string') errors.push(`${where}.${key} must be a string`)
    if (
      raw.headers !== undefined &&
      (!raw.headers || typeof raw.headers !== 'object' || Object.values(raw.headers).some((value) => typeof value !== 'string'))
    )
      errors.push(`${where}.headers must be an object of header name to text`)
  })
  return errors.length ? { ok: false, errors } : { ok: true, examples: input as RuleExample[] }
}

/** One synthetic request as a collection, so examples go through the same parser as real input. */
function exampleCollection(example: RuleExample): ParsedCollection {
  const request = {
    name: example.name,
    request: {
      method: example.method ?? 'GET',
      url: example.url ?? 'https://api.example.test/items',
      description: example.description,
      header: Object.entries(example.headers ?? {}).map(([key, value]) => ({ key, value })),
      ...(example.body !== undefined ? { body: { mode: 'raw', raw: example.body } } : {}),
      ...(example.auth ? { auth: { type: example.auth } } : {}),
    },
  }
  const folders = (example.folder ?? '').split('/').filter(Boolean)
  const item = folders.reduceRight<object>((child, name) => ({ name, item: [child] }), request)
  return parseCollection({ info: { name: 'Example' }, item: [item] })
}

export interface ExampleResult {
  rule: string
  name: string
  expect: 'report' | 'pass'
  reported: boolean
  outcome: 'ok' | 'missed' | 'false-positive' | 'unknown-rule'
}

export function runExamples(set: CustomRuleSet, examples: readonly RuleExample[]): ExampleResult[] {
  return examples.map((example) => {
    const rule = set.rules.find((entry) => entry.id === example.rule)
    const base = { rule: example.rule, name: example.name, expect: example.expect }
    if (!rule) return { ...base, reported: false, outcome: 'unknown-rule' as const }
    // A disabled rule is still previewed here: the author is working on it.
    const reported = evaluateCustomRules(exampleCollection(example), [{ ...rule, enabled: true }]).findings.length > 0
    const outcome = reported === (example.expect === 'report') ? 'ok' : reported ? 'false-positive' : 'missed'
    return { ...base, reported, outcome }
  })
}

export interface RulePreview {
  ruleId: string
  title: string
  off: boolean
  matched: number
  /** Why each request matched: the request, and the value looked at (selector and operation, never the value). */
  matches: Array<{ request: string; location: string }>
  /** Requests the rule looked at and accepted. */
  passed: string[]
  missingExamples: Array<'report' | 'pass'>
}

export interface WorkbenchResult {
  rules: RulePreview[]
  examples: ExampleResult[]
  truncated: boolean
}

function preview(rule: CustomRule, parsed: ParsedCollection | undefined, off: boolean) {
  if (!parsed || off) return { matched: 0, matches: [], passed: [], truncated: false }
  const { findings, truncated } = evaluateCustomRules(parsed, [{ ...rule, enabled: true }])
  const finding = findings[0]
  const byId = new Map(parsed.requests.map((request) => [request.id, request]))
  const matches = (finding?.evidence ?? []).slice(0, WORKBENCH_LIMITS.matchesShown).map((entry) => ({
    request: (entry.requestId && byId.get(entry.requestId)?.name) || 'collection',
    location: entry.location,
  }))
  const flagged = new Set(finding?.affected ?? [])
  const passed = rule.check.selector.startsWith('collection.')
    ? []
    : parsed.requests
        .filter((request) => inScope(rule, request) && !flagged.has(request.id))
        .filter((request) => satisfies(rule.check, selectValue(rule.check.selector, rule.check.name, request, parsed)))
        .slice(0, WORKBENCH_LIMITS.matchesShown)
        .map((request) => request.name)
  return { matched: finding?.evidence.length ?? 0, matches, passed, truncated }
}

/** Runs a validated draft. `disabled` switches rules off for this preview only. */
export function runWorkbench(
  set: CustomRuleSet,
  examples: readonly RuleExample[],
  parsed?: ParsedCollection,
  disabled: readonly string[] = []
): WorkbenchResult {
  let truncated = false
  const rules = set.rules.map((rule) => {
    const off = disabled.includes(rule.id) || !rule.enabled
    const result = preview(rule, parsed, off)
    truncated ||= result.truncated
    const mine = examples.filter((example) => example.rule === rule.id)
    return {
      ruleId: rule.id,
      title: rule.title,
      off,
      matched: result.matched,
      matches: result.matches,
      passed: result.passed,
      missingExamples: (['report', 'pass'] as const).filter((expect) => !mine.some((example) => example.expect === expect)),
    }
  })
  return { rules, examples: runExamples(set, examples), truncated }
}
