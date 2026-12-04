import { runAuditDetailed, type AuditOptions } from './auditor'
import { parseCollection } from './parser'
import { buildRepairDiff, repairDiffReport, type DiffEntry } from './repairDiff'
import { createRepairPlan, type RepairPlan, type RequestExclusions } from './repairEngine'
import { applyCheckedRepairs, detectRepairConflicts, effectiveSelection, unresolvedConflicts } from './repairConflicts'
import { verifyRepairedCollection, type RepairVerification } from './repairVerification'
import { policyDigest } from './provenance'
import { sha256Hex } from './sha256'
import { DEFAULT_SCORE_WEIGHTS, type ScoreWeights } from './severity'

export const REPAIR_PLAN_SCHEMA = 'postscope-repair-plan'

/** A reviewable repair plan. It names fixes and masked changes; it never holds a secret or the repaired file. */
export interface RepairPlanFile {
  schema: typeof REPAIR_PLAN_SCHEMA
  version: 1
  createdWith: string
  input: { sha256: string; bytes: number; name?: string }
  /** Digest of the policy the plan was made under; applying under another policy is refused. */
  policyDigest: string
  selection: string[]
  excluded: Record<string, string[]>
  resolutions: Record<string, string>
  fixes: Array<{ id: string; kind: string; risk: string; title: string; changes: number }>
  changes: DiffEntry[]
}

export class RepairPlanError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'RepairPlanError'
  }
}

export interface PlanSelection {
  /** `default`, `all` or a list of fix ids. */
  select: 'default' | 'all' | readonly string[]
  excluded?: RequestExclusions
  resolutions?: ReadonlyMap<string, string>
}

const encoder = new TextEncoder()

function prepare(rawText: string, audit: AuditOptions) {
  let json: unknown
  try {
    json = JSON.parse(rawText)
  } catch {
    throw new RepairPlanError('the input is not valid JSON')
  }
  const parsed = parseCollection(json)
  const findings = runAuditDetailed(parsed, audit).findings
  return { json, parsed, findings, plan: createRepairPlan(json, parsed, findings) }
}

function chooseFixes(plan: RepairPlan, select: PlanSelection['select']): string[] {
  const auto = plan.fixes.filter((fix) => fix.status === 'auto')
  if (select === 'default') return plan.defaultSelectedFixIds
  if (select === 'all') return auto.map((fix) => fix.id)
  const known = new Set(auto.map((fix) => fix.id))
  const unknown = select.filter((id) => !known.has(id))
  if (unknown.length) throw new RepairPlanError(`unknown or manual fix: ${unknown.join(', ')}`)
  return [...select]
}

const policyDigestOf = (audit: AuditOptions, weights?: ScoreWeights) => policyDigest(audit, weights ?? DEFAULT_SCORE_WEIGHTS)

/** Dry run: the plan and its masked changes. Nothing is written. */
export function createRepairPlanFile(
  rawText: string,
  audit: AuditOptions,
  selection: PlanSelection,
  appVersion: string,
  name?: string,
  weights?: ScoreWeights
) {
  const { json, plan } = prepare(rawText, audit)
  const chosen = chooseFixes(plan, selection.select)
  const conflicts = detectRepairConflicts(json, plan, chosen, selection.excluded)
  const open = unresolvedConflicts(conflicts, selection.resolutions ?? new Map())
  const ids = effectiveSelection(chosen, conflicts, selection.resolutions ?? new Map())
  const diff = buildRepairDiff(json, plan, ids, selection.excluded)
  const file: RepairPlanFile = {
    schema: REPAIR_PLAN_SCHEMA,
    version: 1,
    createdWith: appVersion,
    input: { sha256: sha256Hex(rawText), bytes: encoder.encode(rawText).length, ...(name ? { name } : {}) },
    policyDigest: policyDigestOf(audit, weights),
    selection: ids,
    excluded: Object.fromEntries([...(selection.excluded ?? [])].map(([fix, requests]) => [fix, [...requests].sort()])),
    resolutions: Object.fromEntries(selection.resolutions ?? []),
    fixes: diff.fixes.map((fix) => ({ id: fix.fixId, kind: fix.kind, risk: fix.risk, title: fix.title, changes: fix.changes })),
    changes: diff.entries,
  }
  return { file, report: repairDiffReport(diff), conflicts: open }
}

export function parseRepairPlanFile(text: string): RepairPlanFile {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    throw new RepairPlanError('the plan is not valid JSON')
  }
  const file = value as Partial<RepairPlanFile> | null
  if (!file || file.schema !== REPAIR_PLAN_SCHEMA || file.version !== 1)
    throw new RepairPlanError('this is not a PostScope repair plan (version 1)')
  if (typeof file.input?.sha256 !== 'string' || !Array.isArray(file.selection) || typeof file.policyDigest !== 'string')
    throw new RepairPlanError('the plan is incomplete')
  return file as RepairPlanFile
}

/** The indentation of the source, so repaired output is not reformatted needlessly. */
function indentOf(text: string): string | number {
  const match = text.match(/^\{\r?\n([ \t]+)"/)
  if (!match) return 2
  return match[1].startsWith('\t') ? '\t' : match[1].length
}

export interface AppliedPlan {
  /** The repaired collection text; written only by the caller, to a separate file. */
  text: string
  verification: RepairVerification
}

/**
 * Applies a plan to the file it was made for. A file that changed since the plan, a different policy, a fix that no longer
 * exists, an unresolved conflict or a repair that fails verification all stop it before anything is produced.
 */
export function applyRepairPlanFile(rawText: string, file: RepairPlanFile, audit: AuditOptions, weights?: ScoreWeights): AppliedPlan {
  if (sha256Hex(rawText) !== file.input.sha256)
    throw new RepairPlanError('the input changed since the plan was made (sha256 differs); create the plan again')
  if (policyDigestOf(audit, weights) !== file.policyDigest)
    throw new RepairPlanError('the policy changed since the plan was made; create the plan again')
  const { json, findings, plan } = prepare(rawText, audit)
  const known = new Set(plan.fixes.filter((fix) => fix.status === 'auto').map((fix) => fix.id))
  const missing = file.selection.filter((id) => !known.has(id))
  if (missing.length) throw new RepairPlanError(`the plan names fixes that no longer exist: ${missing.join(', ')}`)
  const excluded = new Map(Object.entries(file.excluded ?? {}).map(([fix, requests]) => [fix, new Set(requests)]))
  const resolutions = new Map(Object.entries(file.resolutions ?? {}))
  const result = applyCheckedRepairs(json, plan, file.selection, { excluded, resolutions })
  const verification = verifyRepairedCollection({
    before: json,
    after: result.fixedJson,
    beforeFindings: findings,
    audit,
    plan,
    selectedFixIds: result.selection,
    skipped: result.skipped,
  })
  if (verification.verdict === 'failed')
    throw new RepairPlanError(`the repaired output failed verification: ${verification.reasons.join('; ')}`)
  return { text: `${JSON.stringify(result.fixedJson, null, indentOf(rawText))}\n`, verification }
}
