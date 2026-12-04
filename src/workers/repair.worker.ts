/// <reference lib="webworker" />
import { computeRepairPreview, type RepairPreviewInput } from '../lib/repairPreview'

const ctx = self as unknown as DedicatedWorkerGlobalScope

ctx.onmessage = (event: MessageEvent<{ id: number; input: RepairPreviewInput }>) => {
  const { id, input } = event.data
  try {
    ctx.postMessage({ id, ok: true, result: computeRepairPreview(input) })
  } catch (error) {
    ctx.postMessage({ id, ok: false, error: error instanceof Error ? error.message : 'Repair preview failed' })
  }
}
