import { applyRepairPlan, type RepairFix, type RepairFixKind, type RepairPlan, type RequestExclusions } from './repairEngine'
import { walk, type RawChange } from './repairDiff'
import { verifyRepair } from './repairInvariants'

export type ConflictKind = 'overlap' | 'auth' | 'variable'

export interface RepairConflict {
  /** Stable for the same two fixes. */
  id: string
  kind: ConflictKind
  fixIds: [string, string]
  /** What a reviewer needs to decide, in words. */
  reason: string
}

/** Choice per conflict: the id of the fix that is kept. The other one is left out of the apply. */
export type ConflictResolutions = ReadonlyMap<string, string>

/** Fix kinds that move the same credential into variables by different routes; on one request only one of each pair can apply. */
const EXCLUSIVE_AUTH: Array<[RepairFixKind, RepairFixKind]> = [
  ['hardcodedAuthToken', 'basicAuthCredentials'],
  ['hardcodedAuthToken', 'hardcodedApiKey'],
  ['basicAuthCredentials', 'hardcodedApiKey'],
]

/**
 * Pairs of different fix kinds that edit the same field by design and are applied in plan order (for example a base URL
 * variable and an environment variable for the same host). They are not reported; any other order dependent overlap is.
 */
const DESIGNED_TOGETHER: Array<[RepairFixKind, RepairFixKind]> = [
  ['authHelperSecrets', 'basicAuthCredentials'],
  ['hardcodedBaseUrl', 'environmentUrl'],
  ['querySecrets', 'hardcodedBaseUrl'],
  ['querySecrets', 'environmentUrl'],
]
const designed = (a: RepairFixKind, b: RepairFixKind) => DESIGNED_TOGETHER.some(([x, y]) => (a === x && b === y) || (a === y && b === x))

/** Order fixes must run in, lowest first. Upgrading a scheme must see the literal URL before a host becomes a variable. */
const RANK: Partial<Record<RepairFixKind, number>> = {
  insecureHttp: 10,
  hardcodedBaseUrl: 20,
  environmentUrl: 21,
  collectionVariables: 90,
  undefinedVariables: 91,
}

const pairId = (kind: ConflictKind, a: string, b: string) => `${kind}:${[a, b].sort().join('+')}`

/** True when one pointer is the other or contains it. */
const overlaps = (a: string, b: string) => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)

/**
 * Finds selected fixes that cannot apply together. Overlap is measured, not guessed: each fix is applied alone to the
 * original and the JSON pointers it changes are compared. Variable additions are compared by name instead of by position.
 */
export function detectRepairConflicts(
  rawJson: unknown,
  plan: RepairPlan,
  selectedFixIds: readonly string[],
  excluded?: RequestExclusions
): RepairConflict[] {
  const selected = plan.fixes.filter((fix) => selectedFixIds.includes(fix.id) && fix.status === 'auto')
  const footprint = new Map<string, string[]>()
  for (const fix of selected) {
    const changes: RawChange[] = []
    walk(rawJson, applyRepairPlan(rawJson, [fix.id], plan, excluded).fixedJson, '', changes)
    footprint.set(
      fix.id,
      changes.map((change) => change.pointer).filter((pointer) => !pointer.startsWith('/variable'))
    )
  }
  const conflicts = new Map<string, RepairConflict>()
  const add = (kind: ConflictKind, a: RepairFix, b: RepairFix, reason: string) => {
    const id = pairId(kind, a.id, b.id)
    if (!conflicts.has(id)) conflicts.set(id, { id, kind, fixIds: [a.id, b.id].sort() as [string, string], reason })
  }
  for (let i = 0; i < selected.length; i += 1) {
    for (let j = i + 1; j < selected.length; j += 1) {
      const a = selected[i]
      const b = selected[j]
      const shared = new Set(a.affectedRequests.map((target) => target.requestId))
      const sameRequest = b.affectedRequests.some((target) => shared.has(target.requestId))
      if (sameRequest && EXCLUSIVE_AUTH.some(([x, y]) => (a.kind === x && b.kind === y) || (a.kind === y && b.kind === x)))
        add('auth', a, b, `"${a.title}" and "${b.title}" both replace the credential of the same request; keep one.`)
      const mine = footprint.get(a.id) ?? []
      const theirs = footprint.get(b.id) ?? []
      const clash = mine.find((pointer) => theirs.some((other) => overlaps(pointer, other)))
      // Fixes that touch the same field are fine when they compose: the order they run in must not change the result.
      if (clash && !(a.kind !== b.kind && designed(a.kind, b.kind)) && !commute(rawJson, plan, a, b, excluded))
        add('overlap', a, b, `"${a.title}" and "${b.title}" both edit ${clash} and give different results depending on order.`)
      const values = new Map((a.variablesToEnsure ?? []).map((variable) => [variable.key, variable.value]))
      const different = (b.variablesToEnsure ?? []).find(
        (variable) => values.has(variable.key) && values.get(variable.key) !== variable.value
      )
      if (different) add('variable', a, b, `"${a.title}" and "${b.title}" both create variable "${different.key}" with different values.`)
    }
  }
  return [...conflicts.values()].sort((x, y) => (x.id < y.id ? -1 : 1))
}

function commute(rawJson: unknown, plan: RepairPlan, a: RepairFix, b: RepairFix, excluded?: RequestExclusions): boolean {
  const run = (first: RepairFix, second: RepairFix) =>
    applyRepairPlan(applyRepairPlan(rawJson, [first.id], plan, excluded).fixedJson, [second.id], plan, excluded).fixedJson
  return JSON.stringify(run(a, b)) === JSON.stringify(run(b, a))
}

/** Conflicts still open: neither side was chosen, or the chosen fix is not part of the conflict. */
export function unresolvedConflicts(conflicts: readonly RepairConflict[], resolutions: ConflictResolutions): RepairConflict[] {
  return conflicts.filter((conflict) => !conflict.fixIds.includes(resolutions.get(conflict.id) ?? ''))
}

/** The selection after resolutions: of each resolved conflict, the fix that was not chosen is dropped. */
export function effectiveSelection(
  selectedFixIds: readonly string[],
  conflicts: readonly RepairConflict[],
  resolutions: ConflictResolutions
): string[] {
  const dropped = new Set<string>()
  for (const conflict of conflicts) {
    const kept = resolutions.get(conflict.id)
    if (kept && conflict.fixIds.includes(kept)) for (const id of conflict.fixIds) if (id !== kept) dropped.add(id)
  }
  return selectedFixIds.filter((id) => !dropped.has(id))
}

/** The plan with its fixes in prerequisite order, ties kept in plan order, so the same selection always applies the same way. */
export function orderedPlan(plan: RepairPlan): RepairPlan {
  const fixes = plan.fixes
    .map((fix, index) => ({ fix, index }))
    .sort((a, b) => (RANK[a.fix.kind] ?? 50) - (RANK[b.fix.kind] ?? 50) || a.index - b.index)
    .map(({ fix }) => fix)
  return { ...plan, fixes }
}

export class RepairConflictError extends Error {
  constructor(readonly conflicts: RepairConflict[]) {
    super(`${conflicts.length} repair conflict(s) need a decision before applying.`)
    this.name = 'RepairConflictError'
  }
}

/**
 * Applies a selection only when it is coherent: unresolved conflicts stop it, resolved ones drop the fix that was not chosen,
 * and the remaining fixes run in prerequisite order.
 */
export function applyCheckedRepairs(
  rawJson: unknown,
  plan: RepairPlan,
  selectedFixIds: readonly string[],
  options: { excluded?: RequestExclusions; resolutions?: ConflictResolutions } = {}
) {
  const resolutions = options.resolutions ?? new Map<string, string>()
  const conflicts = detectRepairConflicts(rawJson, plan, selectedFixIds, options.excluded)
  const open = unresolvedConflicts(conflicts, resolutions)
  if (open.length) throw new RepairConflictError(open)
  const ids = effectiveSelection(selectedFixIds, conflicts, resolutions)
  const applied = applyRepairPlan(rawJson, ids, orderedPlan(plan), options.excluded)
  return { ...applied, conflicts, selection: ids, invariants: verifyRepair(rawJson, applied.fixedJson, plan, ids) }
}
