import { OPTIONAL_PACK_IDS } from './rulePacks'
import type { AuditOptions } from './auditor'
import { limitGaps, type AnalysisLimits } from './analysisLimits'

/** What a result did not check. A run with no findings is a clean result only when nothing was left out. */
export interface Coverage {
  requests: number
  /** Rules switched off by the policy, sorted. */
  disabledRules: string[]
  /** Optional packs that ran, were switched off, or did not apply (auto without identity signals). */
  packs: { ran: string[]; off: string[]; notApplicable: string[] }
  /** Occurrences hidden by a reviewed suppression. */
  suppressed: number
  /** Known occurrences hidden by an accepted baseline. */
  baselined: number
  /** Inputs that could not be resolved. */
  unresolved: string[]
  active: number
  /**
   * `findings`: something to fix. `clean`: nothing found and nothing left out. `clean_with_gaps`: nothing found, but
   * checks were disabled, packs were off, findings were suppressed or inputs were missing, so it is not a fully checked result.
   */
  verdict: 'findings' | 'clean' | 'clean_with_gaps'
  gaps: string[]
  /**
   * `complete` when every part of the input was understood by the checks; `partial` when parser warnings, unsupported protocols,
   * dynamic scripts or unresolved hosts limited the analysis. A partial result never carries a complete-analysis claim.
   */
  analysis: 'complete' | 'partial'
  limits?: AnalysisLimits
  /** What the input's format adapter does not fully read. Absent for Postman, which has none. */
  adapterGaps?: string[]
}

export interface CoverageInput {
  requests: number
  audit: AuditOptions
  /** `AuditResult.packs`. */
  packs: readonly string[]
  active: number
  suppressed: number
  /** Known occurrences hidden by an accepted baseline. */
  baselined?: number
  unresolved?: readonly string[]
  limits?: AnalysisLimits
  /** The adapter's capabilities that are not fully supported (`adapterGaps`). A partial adapter makes the analysis partial. */
  adapterGaps?: readonly string[]
}

export function buildCoverage(input: CoverageInput): Coverage {
  const ran = OPTIONAL_PACK_IDS.filter((id) => input.packs.includes(id))
  const off = OPTIONAL_PACK_IDS.filter((id) => !ran.includes(id) && input.audit.rulePacks?.disabled?.includes(id))
  const notApplicable = OPTIONAL_PACK_IDS.filter((id) => !ran.includes(id) && !off.includes(id))
  const disabledRules = [...(input.audit.disabledRules ?? [])].sort()
  const unresolved = [...(input.unresolved ?? [])]
  const gaps: string[] = []
  if (input.requests === 0) gaps.push('the collection has no requests, so no request checks applied')
  if (disabledRules.length)
    gaps.push(
      `${disabledRules.length} rule(s) switched off: ${disabledRules.slice(0, 5).join(', ')}${disabledRules.length > 5 ? ', ...' : ''}`
    )
  if (off.length) gaps.push(`${off.length} optional pack(s) switched off: ${off.join(', ')}`)
  if (input.suppressed) gaps.push(`${input.suppressed} occurrence(s) suppressed with a reviewed reason`)
  if (input.baselined) gaps.push(`${input.baselined} known occurrence(s) hidden by the baseline`)
  for (const item of unresolved) gaps.push(`unresolved input: ${item}`)
  const limited = input.limits ? limitGaps(input.limits) : []
  gaps.push(...limited)
  const adapter = [...(input.adapterGaps ?? [])]
  gaps.push(...adapter)
  const verdict = input.active > 0 ? 'findings' : gaps.length ? 'clean_with_gaps' : 'clean'
  return {
    requests: input.requests,
    disabledRules,
    packs: { ran, off, notApplicable },
    suppressed: input.suppressed,
    baselined: input.baselined ?? 0,
    unresolved,
    active: input.active,
    verdict,
    gaps,
    analysis: limited.length || adapter.length ? 'partial' : 'complete',
    ...(input.limits ? { limits: input.limits } : {}),
    ...(adapter.length ? { adapterGaps: adapter } : {}),
  }
}

/** Lines for reports and the terminal. Gaps are listed whenever there are any, whether or not findings remain. */
export function coverageLines(coverage: Coverage): string[] {
  const lines = [
    `${coverage.requests} request(s) checked; optional packs: ${coverage.packs.ran.length ? `${coverage.packs.ran.join(', ')} ran` : 'none ran'}${coverage.packs.notApplicable.length ? `, ${coverage.packs.notApplicable.join(', ')} not applicable` : ''}`,
    ...coverage.gaps.map((gap) => `Not checked or not shown: ${gap}`),
  ]
  if (coverage.verdict === 'clean_with_gaps') lines.push('No findings, but this is not a fully checked clean result.')
  if (coverage.verdict === 'clean') lines.push('No findings, and nothing was switched off, suppressed or left unresolved.')
  return lines
}

/** `No findings.`, qualified when checks were switched off, findings suppressed or inputs unresolved. */
export function noFindingsText(provenance: { coverage?: Coverage } | undefined): string {
  const coverage = provenance?.coverage
  if (coverage?.verdict !== 'clean_with_gaps') return 'No findings.'
  // A format the adapter reads only in part: the result is about what was analyzed, not about the whole input.
  if (coverage.adapterGaps?.length) return 'No findings in what was analyzed.'
  return `No findings, but this is not a fully checked clean result: ${coverage.gaps.join('; ')}.`
}
