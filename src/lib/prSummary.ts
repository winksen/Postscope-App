import { RULES, isRuleId } from './rules'
import { SEVERITY_ORDER, isSeverity, type Severity } from './severity'

/**
 * A pull request summary built from a report artifact that an UNTRUSTED job produced. The artifact is data: this module
 * reads a fixed set of fields, checks their types and sizes, ignores everything else, and writes Markdown in which every
 * value is escaped, so nothing in the artifact can add a link, an image, a mention, a heading or markup of its own. It never
 * runs anything from the artifact and never scans: the summary says what the job reported, not what is true.
 */
export const MAX_ARTIFACT_BYTES = 5_000_000
const MAX_FINDINGS_LISTED = 20
const MAX_TEXT = 120

export interface PrSummaryOptions {
  maxFindings?: number
}

export type PrSummaryResult = { ok: true; markdown: string } | { ok: false; problem: string }

interface Row {
  severity: Severity
  ruleId: string
  count: number
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/** Escapes Markdown, neutralizes mentions and issue references, and removes control characters and anything past the limit. */
export function safeText(value: unknown, max = MAX_TEXT): string {
  let text = ''
  for (const char of String(value ?? '')) {
    const code = char.codePointAt(0) as number
    if (
      code < 0x20 ||
      (code >= 0x7f && code <= 0x9f) ||
      (code >= 0x200b && code <= 0x200f) ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069)
    )
      continue
    text += char
  }
  text = text.slice(0, max)
  return text
    .replace(/([\\`*_{}[\]()|#!~+-])/g, '\\$1')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/@/g, '&#64;')
    .replace(/:\/\//g, ':&#47;&#47;')
    .replace(/&(?![#a-z0-9]+;)/gi, '&amp;')
}

function wholeNumber(value: unknown, max: number): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= max ? value : null
}

/** Reads the JSON report of the CLI (`--report json=...`) and returns a bounded Markdown summary. */
export function summarizeReport(text: string, options: PrSummaryOptions = {}): PrSummaryResult {
  if (new TextEncoder().encode(text).length > MAX_ARTIFACT_BYTES)
    return { ok: false, problem: `The report artifact is larger than ${MAX_ARTIFACT_BYTES} bytes.` }
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    return { ok: false, problem: 'The report artifact is not valid JSON.' }
  }
  const report = Array.isArray(json) ? json[0] : json
  if (!isRecord(report) || report.reportVersion !== 2 || !isRecord(report.tool) || report.tool.name !== 'PostScope')
    return { ok: false, problem: 'The artifact is not a PostScope JSON report (version 2).' }
  if (!isRecord(report.score) || !Array.isArray(report.findings)) return { ok: false, problem: 'The report has no score or findings.' }

  const score = wholeNumber(report.score.total, 100)
  if (score === null) return { ok: false, problem: 'The report score is not valid.' }
  const rows = new Map<string, Row>()
  for (const finding of report.findings.slice(0, 5000)) {
    if (!isRecord(finding) || typeof finding.ruleId !== 'string' || !isRuleId(finding.ruleId)) continue
    // The severity of a rule is the one this tool knows, not the one the artifact claims, unless the artifact names a valid level.
    const severity =
      typeof finding.severity === 'string' && isSeverity(finding.severity) ? finding.severity : RULES[finding.ruleId].severity
    const occurrences = Array.isArray(finding.occurrences) ? finding.occurrences.length : 1
    const key = `${severity}:${finding.ruleId}`
    const row = rows.get(key) ?? { severity, ruleId: finding.ruleId, count: 0 }
    row.count += Math.max(1, Math.min(occurrences, 100000))
    rows.set(key, row)
  }
  const counts: Record<Severity, number> = { critical: 0, warning: 0, info: 0 }
  for (const row of rows.values()) counts[row.severity] += row.count
  const ordered = [...rows.values()].sort(
    (a, b) =>
      SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity) || b.count - a.count || a.ruleId.localeCompare(b.ruleId)
  )
  const limit = Math.min(Math.max(options.maxFindings ?? MAX_FINDINGS_LISTED, 1), 50)
  const provenance = isRecord(report.provenance) ? report.provenance : {}
  const policy =
    isRecord(provenance.policy) && typeof provenance.policy.digest === 'string' && /^[0-9a-f]{8,64}$/.test(provenance.policy.digest)
      ? provenance.policy.digest
      : 'unknown'
  const input =
    isRecord(provenance.input) && typeof provenance.input.sha256 === 'string' && /^[0-9a-f]{64}$/.test(provenance.input.sha256)
      ? provenance.input.sha256.slice(0, 12)
      : 'unknown'

  const lines = [
    '## PostScope summary',
    '',
    `Score ${score}/100. ${counts.critical} critical, ${counts.warning} warning, ${counts.info} info.`,
    '',
  ]
  if (ordered.length) {
    lines.push('| Severity | Rule | Occurrences |', '|---|---|---|')
    for (const row of ordered.slice(0, limit)) lines.push(`| ${row.severity} | ${safeText(row.ruleId)} | ${row.count} |`)
    if (ordered.length > limit) lines.push('', `${ordered.length - limit} more rule(s) are in the uploaded report.`)
    lines.push('')
  } else lines.push('No findings were reported.', '')
  lines.push(
    `Input ${input}, policy ${policy}.`,
    '',
    '_This summary was built from a report uploaded by the pull request job. It was not scanned again here, and the pull request code was not run to produce it. Treat it as what the job reported._'
  )
  return { ok: true, markdown: `${lines.join('\n')}\n` }
}
