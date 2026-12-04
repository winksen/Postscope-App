import { computeRepairPreview, type RepairPreviewInput, type RepairPreviewResult } from './repairPreview'
import { StaleJobError, createVersionedJobs } from './versionedJobs'

const TIMEOUT_MS = 60_000

/**
 * Runs the preview in a worker that is stopped when the job is replaced or cancelled, which is what actually frees the
 * thread. Where workers do not exist, or fail to start, the same function runs on the main thread after the current task.
 */
function runInWorker(input: RepairPreviewInput, signal: AbortSignal): Promise<RepairPreviewResult> {
  if (signal.aborted) return Promise.reject(new StaleJobError())
  if (typeof Worker === 'undefined') return runOnMainThread(input, signal)
  let worker: Worker
  try {
    worker = new Worker(new URL('../workers/repair.worker.ts', import.meta.url), { type: 'module' })
  } catch {
    return runOnMainThread(input, signal)
  }
  return new Promise<RepairPreviewResult>((resolve, reject) => {
    const finish = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      worker.terminate()
    }
    const onAbort = () => {
      finish()
      reject(new StaleJobError('The repair preview was cancelled.'))
    }
    const timer = setTimeout(() => {
      finish()
      reject(new Error(`The repair preview timed out after ${TIMEOUT_MS / 1000} seconds.`))
    }, TIMEOUT_MS)
    signal.addEventListener('abort', onAbort, { once: true })
    worker.onmessage = (event: MessageEvent<{ ok: boolean; result?: RepairPreviewResult; error?: string }>) => {
      finish()
      if (event.data.ok && event.data.result) resolve(event.data.result)
      else reject(new Error(event.data.error ?? 'Repair preview failed'))
    }
    worker.onerror = (event) => {
      event.preventDefault?.()
      finish()
      // The worker could not load: fall back rather than leave the page without a plan.
      runOnMainThread(input, signal).then(resolve, reject)
    }
    worker.postMessage({ id: 1, input })
  })
}

function runOnMainThread(input: RepairPreviewInput, signal: AbortSignal): Promise<RepairPreviewResult> {
  return new Promise((resolve, reject) => {
    setTimeout(() => {
      if (signal.aborted) return reject(new StaleJobError())
      try {
        resolve(computeRepairPreview(input))
      } catch (error) {
        reject(error)
      }
    }, 0)
  })
}

/** The repair page's preview jobs: a newer input cancels the older one and only the newest result is delivered. */
export const repairPreviewJobs = createVersionedJobs<RepairPreviewInput, RepairPreviewResult>((input, signal) => runInWorker(input, signal))
