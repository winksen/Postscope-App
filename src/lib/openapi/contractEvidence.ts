import type { ContractIssue, ContractReport } from './contract'
import { locatePointer, type SourceLocation } from './sourcePointer'

/**
 * Evidence for contract checks: every issue keeps the original specification location (file, JSON pointer, line and column)
 * and the output names its own tool and rule ids (`postscope.contract.*`). A companion linter such as Spectral writes its own
 * report under its own name; the two are never merged or renamed, so a reviewer can always tell which tool said what.
 */
export const CONTRACT_TOOL = { name: 'PostScope contract checks', rulePrefix: 'postscope.contract.' } as const

export interface LocatedIssue extends ContractIssue {
  ruleId: string
  file: string
  /** `null` when the pointer cannot be found in the text (for example a location inside a flow collection). */
  location: SourceLocation | null
}

export interface ContractEvidence {
  tool: typeof CONTRACT_TOOL
  file: string
  format: 'json' | 'yaml'
  issues: LocatedIssue[]
  unsupported: ContractReport['unsupported']
  truncated: string[]
  checked: number
  /** What this evidence does and does not cover, so a missing issue is not read as a pass. */
  coverage: string[]
}

export function locateIssues(report: ContractReport, text: string, format: 'json' | 'yaml', file: string): ContractEvidence {
  const issues = report.issues.map((issue): LocatedIssue => ({
    ...issue,
    ruleId: `${CONTRACT_TOOL.rulePrefix}${issue.kind}`,
    file,
    location: locatePointer(text, issue.pointer, format),
  }))
  const coverage = [`${report.checked} example(s) and body(ies) were evaluated against their schemas.`]
  for (const entry of report.unsupported) coverage.push(`${entry.operation}: not evaluated: ${entry.keywords.join(', ')}.`)
  for (const operation of report.truncated) coverage.push(`${operation}: schema evaluation reached its limit and is incomplete.`)
  coverage.push('Specification style and lint rules are not checked here; use Spectral for those.')
  return {
    tool: CONTRACT_TOOL,
    file,
    format,
    issues,
    unsupported: report.unsupported,
    truncated: report.truncated,
    checked: report.checked,
    coverage,
  }
}

/** SARIF 2.1.0 with PostScope as the only tool, so it can sit beside a Spectral SARIF file in one upload. */
export function contractSarif(evidence: ContractEvidence): Record<string, unknown> {
  const rules = [...new Set(evidence.issues.map((issue) => issue.ruleId))].sort().map((id) => ({
    id,
    name: id.slice(CONTRACT_TOOL.rulePrefix.length),
    shortDescription: { text: `Contract check: ${id.slice(CONTRACT_TOOL.rulePrefix.length)}` },
  }))
  return {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [
      {
        tool: { driver: { name: CONTRACT_TOOL.name, rules } },
        results: evidence.issues.map((issue) => ({
          ruleId: issue.ruleId,
          level: 'warning',
          message: { text: `${issue.operation}: ${issue.message}` },
          locations: [
            {
              physicalLocation: {
                artifactLocation: { uri: issue.file },
                ...(issue.location ? { region: { startLine: issue.location.line, startColumn: issue.location.column } } : {}),
              },
              logicalLocations: [{ fullyQualifiedName: issue.pointer, kind: 'member' }],
            },
          ],
        })),
        properties: { coverage: evidence.coverage },
      },
    ],
  }
}

export function contractMarkdown(evidence: ContractEvidence): string {
  const lines = [`# Contract checks for ${evidence.file}`, '', `Tool: ${evidence.tool.name}`, '']
  if (evidence.issues.length === 0) lines.push('No issues were found in what was evaluated.', '')
  for (const issue of evidence.issues) {
    const where = issue.location ? `${issue.file}:${issue.location.line}:${issue.location.column}` : issue.file
    lines.push(`- ${where} \`${issue.pointer}\` (${issue.ruleId}) ${issue.operation}: ${issue.message}`)
  }
  lines.push('', '## Coverage', '', ...evidence.coverage.map((line) => `- ${line}`), '')
  return lines.join('\n')
}
