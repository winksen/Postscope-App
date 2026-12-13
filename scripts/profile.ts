// Times each stage from file text to first result, evidence, repair and export over the bench corpus.
//   npm run profile            prints the table
//   npm run profile -- --write docs/PERFORMANCE_PROFILE.md
import os from 'node:os'
import { writeFileSync } from 'node:fs'
import { performance } from 'node:perf_hooks'
// @ts-expect-error the corpus is plain JavaScript shared with scripts/bench.mjs
import { CORPUS as corpus } from './benchCorpus.mjs'
import { runAuditDetailed } from '../src/lib/auditor'
import { attachEvidencePointers } from '../src/lib/evidencePointers'
import { parseCollection } from '../src/lib/parser'
import { createRepairPlan } from '../src/lib/repairEngine'
import { buildJsonReport, buildSarifReport } from '../src/lib/reportExport'
import { calculateScore } from '../src/lib/scorer'

const CORPUS = corpus as ReadonlyArray<{ id: string; build: () => { text: string } }>

export const STAGES = ['json', 'parse', 'audit', 'score', 'evidence', 'transfer', 'repair', 'export'] as const
type Stage = (typeof STAGES)[number]
export type Timings = Record<Stage, number>

export function profileOnce(text: string): Timings {
  const timings = {} as Timings
  const time = <T>(stage: Stage, work: () => T): T => {
    const start = performance.now()
    const result = work()
    timings[stage] = performance.now() - start
    return result
  }
  const json = time('json', () => JSON.parse(text) as unknown)
  const parsed = time('parse', () => parseCollection(json))
  const { findings } = time('audit', () => runAuditDetailed(parsed))
  const score = time('score', () => calculateScore(parsed, findings))
  const located = time('evidence', () => attachEvidencePointers(json, parsed, findings))
  // What the browser worker pays to hand the result to the page.
  time('transfer', () => structuredClone({ parsed, findings: located, score }))
  time('repair', () => createRepairPlan(json, parsed, findings))
  time('export', () => {
    const context = { parsed, findings: located, score, appVersion: 'profile', sourceText: text }
    buildJsonReport(context)
    buildSarifReport(context)
  })
  return timings
}

const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]

export function profileCase(text: string, warmRuns = 3): { cold: Timings; warm: Timings } {
  const cold = profileOnce(text)
  const runs = Array.from({ length: warmRuns }, () => profileOnce(text))
  const warm = Object.fromEntries(STAGES.map((stage) => [stage, median(runs.map((run) => run[stage]))])) as Timings
  return { cold, warm }
}

/** The stages that together take most of the warm time. */
export function hotspots(warm: Timings, share = 0.7): Stage[] {
  const total = STAGES.reduce((sum, stage) => sum + warm[stage], 0)
  const chosen: Stage[] = []
  let covered = 0
  for (const stage of [...STAGES].sort((a, b) => warm[b] - warm[a])) {
    if (covered >= total * share) break
    chosen.push(stage)
    covered += warm[stage]
  }
  return chosen
}

function main(): void {
  const rows: string[] = []
  const notes: string[] = []
  for (const entry of CORPUS) {
    const { text } = entry.build()
    const { cold, warm } = profileCase(text)
    for (const [kind, timings] of [
      ['cold', cold],
      ['warm', warm],
    ] as const)
      rows.push(`| ${entry.id} | ${kind} | ${STAGES.map((stage) => timings[stage].toFixed(0)).join(' | ')} |`)
    notes.push(`- ${entry.id} (${(text.length / 1e6).toFixed(1)} MB): ${hotspots(warm).join(', ')}`)
    process.stderr.write(`profiled ${entry.id}\n`)
  }
  const report = `# Performance profile

Measured with \`npm run profile -- --write docs/PERFORMANCE_PROFILE.md\`. Times are milliseconds in Node, not in a
browser: \`transfer\` is a structured clone, which stands for the worker hand-off. Cold is the first run of a case in the
process, warm the median of three later runs.

Reference machine: ${os.cpus()[0].model.trim()}, ${os.cpus().length} logical cores, ${Math.round(os.totalmem() / 2 ** 30)} GB, ${process.platform}, Node ${process.version}.

| Case | Run | ${STAGES.join(' | ')} |
|---|---|${STAGES.map(() => '---:').join('|')}|
${rows.join('\n')}

## Dominant stages (70% of warm time)

${notes.join('\n')}

Optimization work targets these stages. A change to another stage needs its own measurement first.
`
  const target = process.argv[process.argv.indexOf('--write') + 1]
  if (process.argv.includes('--write') && target) writeFileSync(target, report)
  else process.stdout.write(report)
}

if (process.argv[1]?.endsWith('profile.ts')) main()
