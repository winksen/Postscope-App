import { runAuditDetailed, type AuditOptions, type Finding } from './auditor'
import { lookupVariableValue } from './environment'
import type { ParsedCollection } from './parser'
import { calculateScore } from './scorer'
import { severityRank, type ScoreWeights, type Severity } from './severity'

/**
 * One collection audited against several explicitly selected environments. Each environment keeps its own outcome: the
 * worst row decides the overall result, so a failing environment never disappears behind a passing average. Variables
 * the inputs do not define are labelled unknown, not assumed safe.
 */
export const MAX_MATRIX_ENVIRONMENTS = 8

export type FailOnLevel = Severity | 'none'
export type MatrixOutcome = 'pass' | 'fail' | 'error'

export interface MatrixRow {
  environment: string
  outcome: MatrixOutcome
  critical: number
  warning: number
  info: number
  score: number
  security: number
  grade: string
  ruleIds: string[]
  /** `{{variables}}` used by requests that neither the environment, the collection nor the globals define. */
  unknownVariables: string[]
  error?: string
}

export interface MatrixDifference {
  ruleId: string
  present: string[]
  absent: string[]
}

export interface EnvironmentMatrix {
  rows: MatrixRow[]
  /** Rules found in some environments but not in all of them. */
  differences: MatrixDifference[]
  overall: MatrixOutcome
  /** Names that were requested but are not environments among the inputs. They were not run. */
  unresolved: string[]
  truncated: boolean
}

const VARIABLE_PATTERN = /\{\{\s*([^{}\s][^{}]*?)\s*\}\}/g

/** Variable names used by requests (url, headers, body, query) that no input defines. Dynamic `$` variables are ignored. */
export function unknownVariables(parsed: ParsedCollection): string[] {
  const used = new Set<string>()
  const collect = (text: string | undefined) => {
    if (!text) return
    for (const match of text.matchAll(VARIABLE_PATTERN)) used.add(match[1])
  }
  for (const request of parsed.requests) {
    collect(request.url)
    collect(request.bodyRaw)
    for (const header of request.headers) {
      collect(header.key)
      collect(header.value)
    }
    for (const param of request.queryParams ?? []) collect(param.value)
    for (const field of request.authFields ?? []) collect(field.value)
    collect(request.basicAuth?.username)
    collect(request.basicAuth?.password)
  }
  return [...used]
    .filter((name) => !name.startsWith('$') && lookupVariableValue(parsed, name) === undefined)
    .sort((a, b) => a.localeCompare(b))
}

export function runEnvironmentMatrix(
  parsed: ParsedCollection,
  selection: 'all' | readonly string[],
  audit: AuditOptions,
  weights: ScoreWeights,
  failOn: FailOnLevel = 'critical'
): EnvironmentMatrix {
  const available = (parsed.environments ?? [])
    .map((environment, index) => ({ environment, index }))
    .filter((item) => item.environment.kind === 'environment')
  const unresolved: string[] = []
  let chosen = available
  if (selection !== 'all') {
    chosen = []
    for (const name of selection) {
      const found = available.filter((item) => item.environment.name.toLowerCase() === name.toLowerCase())
      if (found.length === 1 && !chosen.includes(found[0])) chosen.push(found[0])
      else if (found.length !== 1) unresolved.push(name)
    }
  }
  const truncated = chosen.length > MAX_MATRIX_ENVIRONMENTS
  chosen = chosen.slice(0, MAX_MATRIX_ENVIRONMENTS)

  const rows: MatrixRow[] = chosen.map(({ environment, index }) => {
    const base = {
      environment: environment.name,
      critical: 0,
      warning: 0,
      info: 0,
      score: 0,
      security: 0,
      grade: '-',
      ruleIds: [] as string[],
      unknownVariables: [] as string[],
    }
    try {
      const scoped = { ...parsed, activeEnvironment: index }
      const findings: Finding[] = runAuditDetailed(scoped, audit).findings
      const score = calculateScore(scoped, findings, weights)
      const counts = { critical: 0, warning: 0, info: 0 }
      for (const finding of findings) counts[finding.severity] += 1
      const failing = failOn !== 'none' && findings.some((finding) => severityRank(finding.severity) <= severityRank(failOn))
      return {
        ...base,
        ...counts,
        outcome: failing ? ('fail' as const) : ('pass' as const),
        score: score.total,
        security: score.security,
        grade: score.grade,
        ruleIds: [...new Set(findings.map((finding) => finding.ruleId))].sort(),
        unknownVariables: unknownVariables(scoped),
      }
    } catch (error) {
      return { ...base, outcome: 'error' as const, error: error instanceof Error ? error.message : String(error) }
    }
  })

  const ran = rows.filter((row) => row.outcome !== 'error')
  const every = new Set(ran.flatMap((row) => row.ruleIds))
  const differences: MatrixDifference[] = [...every]
    .sort()
    .map((ruleId) => ({
      ruleId,
      present: ran.filter((row) => row.ruleIds.includes(ruleId)).map((row) => row.environment),
      absent: ran.filter((row) => !row.ruleIds.includes(ruleId)).map((row) => row.environment),
    }))
    .filter((item) => item.absent.length > 0)

  const overall: MatrixOutcome =
    rows.some((row) => row.outcome === 'error') || unresolved.length
      ? 'error'
      : rows.some((row) => row.outcome === 'fail')
        ? 'fail'
        : 'pass'
  return { rows, differences, overall, unresolved, truncated }
}

export function matrixLines(matrix: EnvironmentMatrix): string[] {
  const lines = matrix.rows.map(
    (row) =>
      `${row.environment}: ${row.outcome}${row.error ? ` (${row.error})` : `, score ${row.score}, ${row.critical} critical, ${row.warning} warning, ${row.info} info`}${row.unknownVariables.length ? `, ${row.unknownVariables.length} unknown variable(s): ${row.unknownVariables.slice(0, 10).join(', ')}` : ''}`
  )
  for (const item of matrix.differences) lines.push(`${item.ruleId}: only in ${item.present.join(', ')} (not in ${item.absent.join(', ')})`)
  for (const name of matrix.unresolved) lines.push(`unresolved: environment "${name}" is not among the inputs and was not run`)
  if (matrix.truncated) lines.push(`only the first ${MAX_MATRIX_ENVIRONMENTS} environments were run`)
  lines.push(`overall: ${matrix.overall}`)
  return lines
}
