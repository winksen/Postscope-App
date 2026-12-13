// Budgets for what a user waits for: first result, search, cancel, repair preview and export, on fixed corpus cases.
//   npm run budgets                      print the measurements
//   npm run budgets -- --check           fail when a budget is exceeded
//   npm run budgets -- --report f.json   write the measurements (CI keeps it as an artifact)
import os from 'node:os'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { performance } from 'node:perf_hooks'
import { Worker } from 'node:worker_threads'
// @ts-expect-error the corpus is plain JavaScript shared with scripts/bench.mjs
import { CORPUS as corpus } from './benchCorpus.mjs'
import { runAuditDetailed } from '../src/lib/auditor'
import { parseCollection } from '../src/lib/parser'
import { computeRepairPreview } from '../src/lib/repairPreview'
import { buildJsonReport, buildSarifReport } from '../src/lib/reportExport'
import { searchRequests } from '../src/lib/requestSearch'
import { calculateScore } from '../src/lib/scorer'

const CORPUS = corpus as ReadonlyArray<{ id: string; build: () => { text: string } }>

export const FIXTURES = ['requests-6000', 'iam-heavy', 'long-bodies']
export const METRICS = ['firstResult', 'search', 'cancel', 'repairPreview', 'export', 'peakHeapMB'] as const
export type Metric = (typeof METRICS)[number]

export interface Summary {
  p50: number
  p95: number
}

export function summarize(samples: number[]): Summary {
  const sorted = [...samples].sort((a, b) => a - b)
  const at = (share: number) => sorted[Math.min(sorted.length - 1, Math.ceil(share * sorted.length) - 1)]
  return { p50: at(0.5), p95: at(0.95) }
}

export interface Budgets {
  /** Why the limits are what they are. Change it in the commit that raises a limit. */
  reason: string
  /** Multiples of the calibration loop for times, MB for memory. Applied to the p50. */
  limits: Record<Metric, number>
}

export function overBudget(results: Record<string, Record<Metric, Summary>>, budgets: Budgets): string[] {
  const failures: string[] = []
  for (const [fixture, metrics] of Object.entries(results))
    for (const metric of METRICS)
      if (metrics[metric].p50 > budgets.limits[metric])
        failures.push(`${fixture} ${metric}: ${metrics[metric].p50.toFixed(2)} is over the budget of ${budgets.limits[metric]}`)
  return failures
}

const time = <T>(work: () => T): [number, T] => {
  const start = performance.now()
  const result = work()
  return [performance.now() - start, result]
}

/** Fixed CPU work, so a time is compared as a multiple of it and holds on machines of different speed. */
function calibrate(): number {
  const [elapsed] = time(() => {
    let digest = 'seed'
    for (let round = 0; round < 20_000; round += 1) digest = createHash('sha256').update(digest).digest('hex')
  })
  return elapsed
}

/** Cancelling is ending the worker: the time until a busy one is gone. */
async function cancelTime(): Promise<number> {
  const worker = new Worker('for (;;) {}', { eval: true })
  await new Promise((resolve) => worker.once('online', resolve))
  const start = performance.now()
  await worker.terminate()
  return performance.now() - start
}

export async function measure(text: string, runs: number, calibration: number): Promise<Record<Metric, Summary>> {
  const samples = Object.fromEntries(METRICS.map((metric) => [metric, [] as number[]])) as Record<Metric, number[]>
  for (let run = 0; run < runs; run += 1) {
    const [first, { parsed, findings, score }] = time(() => {
      const parsed = parseCollection(JSON.parse(text))
      const { findings } = runAuditDetailed(parsed)
      return { parsed, findings, score: calculateScore(parsed, findings) }
    })
    samples.firstResult.push(first / calibration)
    samples.search.push(time(() => searchRequests(parsed.requests, 'nothing matches this'))[0] / calibration)
    samples.cancel.push((await cancelTime()) / calibration)
    samples.repairPreview.push(time(() => computeRepairPreview({ raw: text, findings, parsed }))[0] / calibration)
    const context = { parsed, findings, score, appVersion: 'budget', sourceText: text }
    samples.export.push(time(() => [buildJsonReport(context), buildSarifReport(context)])[0] / calibration)
    samples.peakHeapMB.push(process.memoryUsage().heapUsed / 2 ** 20)
  }
  return Object.fromEntries(METRICS.map((metric) => [metric, summarize(samples[metric])])) as Record<Metric, Summary>
}

async function main(): Promise<void> {
  const calibration = summarize(Array.from({ length: 7 }, calibrate)).p50
  const results: Record<string, Record<Metric, Summary>> = {}
  for (const id of FIXTURES) {
    const entry = CORPUS.find((candidate) => candidate.id === id)
    if (!entry) throw new Error(`unknown corpus case ${id}`)
    results[id] = await measure(entry.build().text, 7, calibration)
    for (const metric of METRICS)
      process.stdout.write(`${id} ${metric}: p50 ${results[id][metric].p50.toFixed(2)}, p95 ${results[id][metric].p95.toFixed(2)}\n`)
  }
  const environment = `${os.cpus()[0].model.trim()} x${os.cpus().length}, ${process.platform}, Node ${process.version}, calibration ${calibration.toFixed(1)} ms`
  process.stdout.write(`${environment}\n`)
  const report = process.argv[process.argv.indexOf('--report') + 1]
  if (process.argv.includes('--report') && report) writeFileSync(report, JSON.stringify({ environment, results }, null, 2))
  if (!process.argv.includes('--check')) return
  const budgets = JSON.parse(readFileSync(new URL('./budgets.json', import.meta.url), 'utf8')) as Budgets
  const failures = overBudget(results, budgets)
  for (const failure of failures) process.stderr.write(`${failure}\n`)
  if (failures.length) process.exitCode = 1
}

if (process.argv[1]?.endsWith('budgets.ts')) void main()
