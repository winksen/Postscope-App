import fs from 'node:fs'
import path from 'node:path'
import { readBrunoDirectory } from '../server/brunoReader'
import { runAuditDetailed, type AuditOptions, type Finding } from '../src/lib/auditor'
import { parseBrunoCollection } from '../src/lib/bruno/collection'
import { locateFindings } from '../src/lib/bruno/evidence'
import { attachEvidencePointers } from '../src/lib/evidencePointers'
import { checkInputBytes } from '../src/lib/inputLimits'
import { checkSpecificationExamples } from '../src/lib/openapi/contract'
import { locateIssues } from '../src/lib/openapi/contractEvidence'
import { parseOpenApiText } from '../src/lib/openapi/parse'
import { locatePointer } from '../src/lib/openapi/sourcePointer'
import { parseCollection } from '../src/lib/parser'
import type { Severity } from '../src/lib/severity'

/** One problem at one place in a file, the shape an editor's problem matcher reads. */
export interface Diagnostic {
  file: string
  line: number
  column: number
  severity: 'error' | 'warning' | 'info'
  rule: string
  message: string
  remediation: string
}

const LEVEL: Record<Severity, Diagnostic['severity']> = { critical: 'error', warning: 'warning', info: 'info' }
const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim()

const entry = (finding: Finding, file: string, line: number, column: number): Diagnostic => ({
  file,
  line,
  column,
  severity: LEVEL[finding.severity],
  rule: finding.ruleId,
  message: oneLine(finding.title),
  remediation: oneLine(finding.recommendation),
})

function postman(file: string, text: string, json: unknown, audit: AuditOptions): Diagnostic[] {
  const parsed = parseCollection(json)
  const findings = attachEvidencePointers(json, parsed, runAuditDetailed(parsed, audit).findings)
  return findings.flatMap((finding) =>
    (finding.evidence?.length ? finding.evidence : [undefined]).map((evidence) => {
      const at = evidence?.pointer ? locatePointer(text, evidence.pointer, 'json') : null
      return entry(finding, file, at?.line ?? 1, at?.column ?? 1)
    })
  )
}

function bruno(root: string, shown: string, audit: AuditOptions): Diagnostic[] {
  const { files } = readBrunoDirectory(root)
  const collection = parseBrunoCollection(files)
  const parsed = parseCollection(collection.postman)
  const findings = runAuditDetailed(parsed, audit).findings
  const byId = new Map(findings.map((finding) => [finding.id, finding]))
  return locateFindings(files, collection.sourceMap, parsed, findings).map((place) =>
    entry(byId.get(place.findingId) as Finding, `${shown.replace(/[\\/]+$/, '')}/${place.file}`, place.line, 1)
  )
}

/** Diagnostics for a Postman export, an OpenAPI document or a Bruno collection folder. Throws on unreadable input. */
export function diagnose(input: string, audit: AuditOptions = {}): Diagnostic[] {
  const shown = input.replace(/\\/g, '/')
  if (fs.statSync(input).isDirectory()) return bruno(input, shown, audit)
  if (path.basename(input) === 'bruno.json') return bruno(path.dirname(input), path.posix.dirname(shown), audit)
  const refusal = checkInputBytes(fs.statSync(input).size, 'collection', input)
  if (refusal) throw new Error(refusal.message)
  const text = fs.readFileSync(input, 'utf8')
  const openapi = parseOpenApiText(text)
  if (openapi.ok) {
    const report = checkSpecificationExamples(openapi.document)
    return locateIssues(report, text, openapi.format, shown).issues.map((issue) => ({
      file: shown,
      line: issue.location?.line ?? 1,
      column: issue.location?.column ?? 1,
      severity: 'warning',
      rule: issue.ruleId,
      message: oneLine(issue.message),
      remediation: 'Make the example and its schema agree.',
    }))
  }
  return postman(shown, text, JSON.parse(text), audit)
}

export const diagnosticLine = (d: Diagnostic): string =>
  `${d.file}:${d.line}:${d.column}: ${d.severity} ${d.rule}: ${d.message}. ${d.remediation}`
