import type { Finding } from './auditor'
import { parseCollection, type ParsedCollection } from './parser'
import { createRepairPlan, type RepairPlan } from './repairEngine'

/** Input of a preview job: the collection text and the findings the page already shows for it. */
export interface RepairPreviewInput {
  raw: string
  findings: Finding[]
  /** The parsed collection the page analyzed (with its environments); parsed again from `raw` when absent. */
  parsed?: ParsedCollection
}

export interface RepairPreviewResult {
  plan: RepairPlan
}

/** Parsing, plan generation and the snippets of every fix. It is the same function on the worker and on the main thread fallback. */
export function computeRepairPreview(input: RepairPreviewInput): RepairPreviewResult {
  const json = JSON.parse(input.raw) as unknown
  return { plan: createRepairPlan(json, input.parsed ?? parseCollection(json), input.findings) }
}
