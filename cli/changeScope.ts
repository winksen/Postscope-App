import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { globToPathRegExp } from './inputs'

/**
 * Changed-file scanning. Given what changed between a Git revision and the working tree, decide which collections to scan
 * again and say, for every candidate, why it is scanned or skipped. Nothing here runs a Git hook: Git is called with its
 * hook and filesystem-monitor settings switched off and only for read commands.
 */
export type ChangeKind = 'added' | 'modified' | 'deleted'

export interface FileChange {
  /** Absolute path with forward slashes. */
  file: string
  kind: ChangeKind
}

export interface Candidate {
  /** The collection file as given to the scanner. */
  file: string
  /** The project config that applies to it, if any. */
  configFile?: string
  /** Environment and globals files analyzed with it. */
  environments: string[]
}

export interface ScopeDecision {
  file: string
  action: 'scan' | 'skip'
  reason: string
}

export interface ScopePlan {
  base: string
  decisions: ScopeDecision[]
  /** Collection files that were deleted since the base. They are reported, never scanned. */
  deleted: string[]
  /** Candidates left out by --include or --exclude. */
  filtered: string[]
  /** True when nothing needs scanning. */
  nothingToScan: boolean
  /** Why a shared input forced every collection to be scanned, if it did. */
  sharedChange?: string
}

const norm = (file: string): string => path.resolve(file).replace(/\\/g, '/')
const COLLECTION = /\.postman_collection\.json$/i

export interface ScopeInput {
  base: string
  changes: FileChange[]
  candidates: Candidate[]
  /** Files every collection depends on: the deployment policy, the baseline, the manifest and explicit environments. */
  shared: string[]
  include: string[]
  exclude: string[]
  /** Directory the include and exclude globs are relative to. */
  root: string
}

/**
 * The plan is a function of its input only: the same changes always give the same decisions in the same order, so
 * unchanged inputs are skipped deterministically.
 */
export function planScope(input: ScopeInput): ScopePlan {
  const changed = new Map(input.changes.map((change) => [norm(change.file), change.kind]))
  const root = norm(input.root)
  const rel = (file: string) => {
    const full = norm(file)
    return full.startsWith(`${root}/`) ? full.slice(root.length + 1) : full
  }
  const include = input.include.map(globToPathRegExp)
  const exclude = input.exclude.map(globToPathRegExp)
  const passes = (file: string) =>
    (include.length === 0 || include.some((re) => re.test(rel(file)))) && !exclude.some((re) => re.test(rel(file)))

  const sharedHit = input.shared.map(norm).find((file) => changed.has(file))
  const deleted = input.changes
    .filter((change) => change.kind === 'deleted' && COLLECTION.test(change.file))
    .map((change) => norm(change.file))
    .sort()

  const decisions: ScopeDecision[] = []
  const filtered: string[] = []
  for (const candidate of [...input.candidates].sort((a, b) => norm(a.file).localeCompare(norm(b.file)))) {
    if (!passes(candidate.file)) {
      filtered.push(norm(candidate.file))
      continue
    }
    const self = changed.get(norm(candidate.file))
    const config = candidate.configFile && changed.has(norm(candidate.configFile)) ? candidate.configFile : undefined
    const environment = candidate.environments.find((file) => changed.has(norm(file)))
    let reason: string | null = null
    if (self && self !== 'deleted') reason = `the collection was ${self}`
    else if (sharedHit) reason = `shared input changed: ${rel(sharedHit)}`
    else if (config) reason = `its project config changed: ${rel(config)}`
    else if (environment) reason = `an environment it uses changed: ${rel(environment)}`
    decisions.push(
      reason
        ? { file: norm(candidate.file), action: 'scan', reason }
        : { file: norm(candidate.file), action: 'skip', reason: `unchanged since ${input.base}` }
    )
  }
  return {
    base: input.base,
    decisions,
    deleted,
    filtered,
    nothingToScan: !decisions.some((decision) => decision.action === 'scan'),
    ...(sharedHit ? { sharedChange: rel(sharedHit) } : {}),
  }
}

export function scopeLines(plan: ScopePlan): string[] {
  const lines = [
    `Changed since ${plan.base}: ${plan.decisions.filter((d) => d.action === 'scan').length} to scan, ${plan.decisions.filter((d) => d.action === 'skip').length} unchanged`,
  ]
  if (plan.sharedChange) lines.push(`A shared input changed (${plan.sharedChange}), so every collection is scanned again.`)
  for (const decision of plan.decisions)
    lines.push(`  ${decision.action === 'scan' ? 'scan' : 'skip'} ${decision.file}: ${decision.reason}`)
  for (const file of plan.deleted) lines.push(`  deleted ${file}: not scanned; review whether its findings were accepted or resolved`)
  for (const file of plan.filtered) lines.push(`  excluded ${file}: left out by --include or --exclude`)
  if (plan.nothingToScan) lines.push('No collection needs scanning.')
  return lines
}

const REVISION = /^[A-Za-z0-9._/~^@{}:-]{1,200}$/

/** Read-only Git: no hooks, no filesystem monitor, no pager, no prompts, and arguments are never read by a shell. */
function git(args: string[], cwd: string): string {
  return execFileSync('git', ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=', '--no-pager', ...args], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
  })
}

export class ChangeScopeError extends Error {}

/** Files changed between `base` and the working tree, plus new files that are not ignored. */
export function gitChanges(base: string, cwd: string): { root: string; changes: FileChange[] } {
  if (!REVISION.test(base) || base.startsWith('-')) throw new ChangeScopeError(`"${base}" is not a revision name.`)
  let root: string
  try {
    root = git(['rev-parse', '--show-toplevel'], cwd).trim()
    git(['rev-parse', '--verify', '--quiet', `${base}^{commit}`], cwd)
  } catch {
    throw new ChangeScopeError(`Cannot compare with "${base}": this is not a Git repository or the revision does not exist.`)
  }
  const kinds: Record<string, ChangeKind> = { A: 'added', M: 'modified', T: 'modified', D: 'deleted' }
  const out = new Map<string, ChangeKind>()
  for (const line of git(['diff', '--name-status', '--no-renames', '-z', base, '--'], root)
    .split('\0')
    .reduce<string[][]>((rows, part, index, all) => {
      if (index % 2 === 0 && part) rows.push([part, all[index + 1] ?? ''])
      return rows
    }, [])) {
    const kind = kinds[line[0][0]]
    if (kind && line[1]) out.set(path.join(root, line[1]), kind)
  }
  for (const file of git(['ls-files', '--others', '--exclude-standard', '-z'], root).split('\0').filter(Boolean))
    out.set(path.join(root, file), 'added')
  return { root, changes: [...out].map(([file, kind]) => ({ file, kind })) }
}
