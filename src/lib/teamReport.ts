import { escapeMarkdown } from './reportExport'
import { exceptionInForce, type ExceptionState } from './exceptionRequest'
import { ownerLabel, type FindingOwner } from './findingOwner'
import type { OccurrenceRecord } from './occurrenceReconcile'
import type { ReportPrivacy } from './reportPrivacy'
import type { GateResult, ReviewSnapshot } from './reviewSnapshot'
import { RULES, isRuleId } from './rules'
import { isCredentialRule, type RotationState } from './rotationGuide'
import { severityRank, type Severity } from './severity'

/** Version of the team review report document. */
export const TEAM_REPORT_VERSION = 1
export const TEAM_REPORT_SCHEMA = 'postscope-team-review-report'

const MAX_LISTED = 100

export interface TeamReportException {
  id: string
  state: ExceptionState
  expires: string
  requestedBy: string
  decidedBy?: string
  workflowIds: readonly string[]
}

export interface TeamReportInput {
  projectId: string
  /** Revision the reader asked for and the newest revision of the same collection. */
  collectionId: string
  revision: number
  current: ReviewSnapshot
  occurrences: readonly OccurrenceRecord[]
  exceptions: readonly TeamReportException[]
  gate: GateResult
  /** The newest rotation state per occurrence. */
  rotations?: ReadonlyMap<string, RotationState>
  /** Only the collection name is ever shown, and never under the external profile. */
  collectionName?: string
  generatedAt: Date
  privacy?: ReportPrivacy
}

export interface TeamReportItem {
  workflowId: string
  ruleId: string
  severity: Severity
  /** Human status. `accepted_risk` appears here only when an approved exception is in force. */
  status: string
  owner: string | null
  dueDate: string | null
  overdue: boolean
  /** For a credential finding: whether a person recorded a rotation. A record is never proof that the credential was revoked. */
  rotation: RotationState | 'none' | null
  /** The id of the approved exception that covers it, when one is in force. */
  exceptionId: string | null
  /** Request name and location. Left out of the external profile. */
  where?: string
}

export interface TeamReport {
  schema: string
  version: number
  generatedAt: string
  profile: 'internal' | 'external'
  collection: { revision: number; latestRevision: number; name?: string }
  /** Every count below is the length of one of the lists, so a reader can trace it. */
  summary: {
    unresolved: number
    bySeverity: Record<Severity, number>
    unowned: number
    overdue: number
    acceptedWithException: number
    /** Credential findings with no rotation record. */
    credentialsWithoutRotation: number
    exceptionsExpiringSoon: number
  }
  unresolved: TeamReportItem[]
  acceptedRisks: TeamReportItem[]
  decisions: {
    gate: { pass: boolean; reason: string; stale: string[] }
    exceptionsInForce: Array<{ id: string; expires: string; approvedBy: string | null; findings: number }>
  }
  freshness: { scanRevision: number | null; latestRevision: number; scanIsCurrent: boolean; notes: string[] }
  provenance: { policyVersion: number; policyDigest: string; rulesetDigest: string; contentHash: string }
  nextActions: string[]
}

const emptySeverity = (): Record<Severity, number> => ({ critical: 0, warning: 0, info: 0 })

function severityOf(ruleId: string): Severity {
  return isRuleId(ruleId) ? RULES[ruleId].severity : 'info'
}

function ownerOf(owner: FindingOwner | undefined, external: boolean): string | null {
  if (!owner) return null
  return external ? (owner.type === 'group' ? 'a team' : 'a person') : ownerLabel(owner)
}

/**
 * A concise report of what is still unresolved, who owns it, what was accepted and whether the approval still applies.
 * It is built from stored occurrences and decisions only: no evidence, no secret value, no request body. The external
 * profile also drops people, request names and locations, so it can be shared outside the organization.
 */
export function buildTeamReport(input: TeamReportInput): TeamReport {
  const external = input.privacy?.profile === 'external'
  const today = input.generatedAt.toISOString().slice(0, 10)
  const soon = new Date(input.generatedAt.getTime() + 14 * 86_400_000).toISOString().slice(0, 10)

  const inForce = input.exceptions.filter((exception) => exceptionInForce(exception.state, exception.expires, today))
  const covering = new Map<string, string>()
  for (const exception of inForce) for (const id of exception.workflowIds) if (!covering.has(id)) covering.set(id, exception.id)

  const present = input.occurrences.filter((record) => record.present)
  const items: TeamReportItem[] = present.map((record) => {
    const exceptionId = covering.get(record.workflowId) ?? null
    const status = record.status ?? 'open'
    const where = [record.requestId, record.location].filter(Boolean).join(': ')
    return {
      workflowId: record.workflowId,
      ruleId: record.ruleId,
      severity: severityOf(record.ruleId),
      status: exceptionId && status === 'accepted_risk' ? 'accepted_risk' : status === 'accepted_risk' ? 'open' : status,
      owner: ownerOf(record.owner, external),
      dueDate: record.dueDate ?? null,
      overdue: !!record.dueDate && today > record.dueDate,
      rotation: isCredentialRule(record.ruleId) ? (input.rotations?.get(record.workflowId) ?? 'none') : null,
      exceptionId,
      ...(!external && where ? { where } : {}),
    }
  })
  const order = (a: TeamReportItem, b: TeamReportItem) =>
    severityRank(a.severity) - severityRank(b.severity) || a.ruleId.localeCompare(b.ruleId) || a.workflowId.localeCompare(b.workflowId)
  const acceptedRisks = items.filter((item) => item.exceptionId && item.status === 'accepted_risk').sort(order)
  const unresolved = items.filter((item) => !(item.exceptionId && item.status === 'accepted_risk')).sort(order)

  const bySeverity = emptySeverity()
  for (const item of unresolved) bySeverity[item.severity] += 1
  const unowned = unresolved.filter((item) => !item.owner).length
  const overdue = unresolved.filter((item) => item.overdue).length
  const expiringSoon = inForce.filter((exception) => exception.expires <= soon).length

  const scanRevision =
    present.length || input.occurrences.length ? Math.max(...input.occurrences.map((record) => record.lastRevision)) : null
  const scanIsCurrent = scanRevision !== null && scanRevision >= input.current.revision
  const unrotated = unresolved.filter((item) => item.rotation === 'none').length
  const notes: string[] = []
  if (scanRevision === null) notes.push('No scan results are stored for this collection, so nothing here can be called resolved.')
  else if (!scanIsCurrent)
    notes.push(
      `The latest scan results are from revision ${scanRevision}, but revision ${input.current.revision} exists. Scan the newest revision before relying on these counts.`
    )
  const stale = input.gate.stale ?? []
  if (stale.length) notes.push(`The last approval no longer applies: ${stale.join('; ')}.`)

  const nextActions: string[] = []
  if (!scanIsCurrent) nextActions.push('Scan the newest revision so the counts reflect it.')
  if (bySeverity.critical > 0) nextActions.push(`Fix or formally accept ${bySeverity.critical} critical finding(s) first.`)
  if (unowned > 0) nextActions.push(`Assign an owner to ${unowned} finding(s) that have none.`)
  if (overdue > 0) nextActions.push(`Review ${overdue} overdue finding(s): fix them or move the due date with a reason.`)
  if (expiringSoon > 0) nextActions.push(`Renew or retire ${expiringSoon} accepted risk(s) that end within 14 days.`)
  if (unrotated > 0)
    nextActions.push(
      `Rotate the exposed credential behind ${unrotated} finding(s). Redacting a file does not revoke a credential; record the rotation when it is done.`
    )
  if (!input.gate.pass) nextActions.push(`Obtain a review decision: ${input.gate.reason}.`)
  if (nextActions.length === 0) nextActions.push('Nothing is waiting: no unresolved findings need action and the approval is current.')

  return {
    schema: TEAM_REPORT_SCHEMA,
    version: TEAM_REPORT_VERSION,
    generatedAt: input.generatedAt.toISOString(),
    profile: external ? 'external' : 'internal',
    collection: {
      revision: input.revision,
      latestRevision: input.current.revision,
      ...(!external && input.collectionName ? { name: input.collectionName } : {}),
    },
    summary: {
      unresolved: unresolved.length,
      bySeverity,
      unowned,
      overdue,
      acceptedWithException: acceptedRisks.length,
      credentialsWithoutRotation: unrotated,
      exceptionsExpiringSoon: expiringSoon,
    },
    unresolved,
    acceptedRisks,
    decisions: {
      gate: { pass: input.gate.pass, reason: input.gate.reason, stale },
      exceptionsInForce: inForce
        .map((exception) => ({
          id: exception.id,
          expires: exception.expires,
          approvedBy: external ? null : (exception.decidedBy ?? null),
          findings: exception.workflowIds.length,
        }))
        .sort((a, b) => a.expires.localeCompare(b.expires) || a.id.localeCompare(b.id)),
    },
    freshness: { scanRevision, latestRevision: input.current.revision, scanIsCurrent, notes },
    provenance: {
      policyVersion: input.current.policyVersion,
      policyDigest: input.current.policyDigest,
      rulesetDigest: input.current.rulesetDigest,
      contentHash: input.current.contentHash,
    },
    nextActions,
  }
}

function redact(text: string, privacy?: ReportPrivacy): string {
  let out = text
  for (const term of privacy?.internalIdentifiers ?? []) if (term.length >= 3) out = out.split(term).join('[redacted]')
  return out
}

/** Markdown for a ticket, a status meeting or an audit. */
export function teamReportMarkdown(report: TeamReport, privacy?: ReportPrivacy): string {
  const { summary } = report
  const lines: string[] = ['# Team review report', '']
  lines.push(
    `Revision ${report.collection.revision} of ${report.collection.latestRevision}${report.collection.name ? ` of ${escapeMarkdown(report.collection.name)}` : ''}. Generated ${report.generatedAt}. Profile: ${report.profile}.`,
    ''
  )
  if (report.freshness.notes.length) lines.push(...report.freshness.notes.map((note) => `> ${escapeMarkdown(note)}`), '')
  lines.push(
    '## Summary',
    '',
    `- Unresolved: ${summary.unresolved} (critical ${summary.bySeverity.critical}, warning ${summary.bySeverity.warning}, info ${summary.bySeverity.info})`,
    `- Without an owner: ${summary.unowned}`,
    `- Exposed credentials with no rotation record: ${summary.credentialsWithoutRotation}`,
    `- Overdue: ${summary.overdue}`,
    `- Accepted with an approved exception: ${summary.acceptedWithException}`,
    `- Accepted risks ending within 14 days: ${summary.exceptionsExpiringSoon}`,
    `- Approval: ${report.decisions.gate.pass ? 'valid' : 'not valid'} (${escapeMarkdown(report.decisions.gate.reason)})`,
    ''
  )
  const rows = (items: TeamReportItem[]) => {
    const shown = items.slice(0, MAX_LISTED).map((item) => {
      const cells = [
        item.severity,
        item.ruleId,
        item.owner ?? 'unowned',
        item.dueDate ?? '',
        item.exceptionId ?? '',
        item.workflowId.slice(0, 12),
      ]
      if (report.profile === 'internal') cells.push(escapeMarkdown(item.where ?? ''))
      return `| ${cells.join(' | ')} |`
    })
    if (items.length > MAX_LISTED) shown.push(`| ... and ${items.length - MAX_LISTED} more (see the JSON report) |`)
    return shown
  }
  const header =
    report.profile === 'internal'
      ? '| Severity | Rule | Owner | Due | Exception | Id | Where |\n|---|---|---|---|---|---|---|'
      : '| Severity | Rule | Owner | Due | Exception | Id |\n|---|---|---|---|---|---|'
  if (report.unresolved.length) lines.push('## Unresolved findings', '', header, ...rows(report.unresolved), '')
  if (report.acceptedRisks.length) lines.push('## Accepted risks', '', header, ...rows(report.acceptedRisks), '')
  lines.push('## Next actions', '', ...report.nextActions.map((action) => `- ${escapeMarkdown(action)}`), '')
  lines.push(
    '## Provenance',
    '',
    `- Policy version ${report.provenance.policyVersion} (${report.provenance.policyDigest})`,
    `- Ruleset ${report.provenance.rulesetDigest}`,
    `- Content ${report.provenance.contentHash}`,
    ''
  )
  return redact(`${lines.join('\n').trimEnd()}\n`, privacy)
}

export function teamReportJson(report: TeamReport, privacy?: ReportPrivacy): string {
  return redact(JSON.stringify(report, null, 2), privacy)
}
