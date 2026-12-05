import { canonicalJson } from './canonicalJson'
import { RULES, isRuleId } from './rules'
import { containsSecretPattern } from './secretPatterns'
import { sha256Hex } from './sha256'
import type { Severity } from './severity'

/**
 * Turning a finding into an issue for a tracker, without sending what was found. The body is built only from the rule
 * catalog (what the rule is, why it matters, how to fix it), the severity and the occurrence reference. It has no request
 * name, no location, no evidence preview, no value and no collection name: the people who work the issue sign in to
 * PostScope for those. A hidden marker in the body ties the issue to the occurrence, so a second publication finds the
 * same issue instead of opening another.
 */
export const ISSUE_LABEL = 'postscope'
export const MAX_ISSUES_PER_PUBLISH = 25
export const REPOSITORY = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/
const MARKER = /<!-- postscope:v1 project=(prj_[0-9a-f]{16}) workflow=(fo1_[0-9a-f]{24}) -->/

export interface IssueSource {
  projectId: string
  workflowId: string
  ruleId: string
}

export interface IssueDraft {
  workflowId: string
  ruleId: string
  severity: Severity
  title: string
  body: string
  labels: string[]
  bodyDigest: string
}

export function markerFor(projectId: string, workflowId: string): string {
  return `<!-- postscope:v1 project=${projectId} workflow=${workflowId} -->`
}

/** The occurrence an issue body was written for, or null when it is not one of ours. */
export function parseMarker(body: string | null | undefined): { projectId: string; workflowId: string } | null {
  const match = body?.match(MARKER)
  return match ? { projectId: match[1], workflowId: match[2] } : null
}

export function buildIssueDraft(source: IssueSource): { ok: true; draft: IssueDraft } | { ok: false; problem: string } {
  if (!isRuleId(source.ruleId)) return { ok: false, problem: `The rule ${source.ruleId.slice(0, 40)} is not in the catalog.` }
  const rule = RULES[source.ruleId]
  const title = `[PostScope] ${rule.title} (${rule.severity})`.slice(0, 120)
  const lines = [
    markerFor(source.projectId, source.workflowId),
    `**Severity:** ${rule.severity}  |  **Category:** ${rule.category}${rule.cwe ? `  |  **${rule.cwe}**` : ''}`,
    '',
    `**Rule:** \`${rule.id}\`: ${rule.title}`,
    '',
    rule.description,
    '',
    `**Recommended fix:** ${rule.recommendation}`,
    '',
    `**Reference:** \`${source.workflowId}\``,
    '',
    'Where this occurs is in PostScope, under the project that raised it. This issue holds no request data, evidence or secrets on purpose.',
  ]
  const body = lines.join('\n')
  if (containsSecretPattern(title) || containsSecretPattern(body))
    return { ok: false, problem: 'The issue text matched a secret pattern and was not built.' }
  return {
    ok: true,
    draft: {
      workflowId: source.workflowId,
      ruleId: source.ruleId,
      severity: rule.severity,
      title,
      body,
      labels: [ISSUE_LABEL],
      bodyDigest: sha256Hex(`${title}\n${body}`),
    },
  }
}

/** What a person confirms. Publishing is refused when what would be sent now differs from what they saw. */
export function previewDigest(repo: string, drafts: readonly IssueDraft[]): string {
  return sha256Hex(canonicalJson({ repo, drafts: drafts.map((draft) => [draft.workflowId, draft.bodyDigest]) })).slice(0, 32)
}

export type IssueAction = 'created' | 'updated' | 'unchanged' | 'adopted' | 'closed-remotely' | 'failed'

export interface IssueOutcome {
  workflowId: string
  action: IssueAction
  issueNumber?: number
  reason?: string
}
