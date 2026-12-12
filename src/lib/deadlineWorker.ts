/** The part of `Worker` that a bounded run needs, so the deadline can be tested without a browser. */
export interface TaskWorker {
  onmessage: ((event: { data: unknown }) => void) | null
  onerror: ((event: unknown) => void) | null
  postMessage(message: unknown): void
  terminate(): void
}

export class DeadlineError extends Error {}

/**
 * Sends one message to a fresh worker and ends the worker after the reply or after `ms`. Ending the thread is the
 * only way to stop a regular expression that is still backtracking.
 */
export function runWithDeadline<T>(create: () => TaskWorker, message: unknown, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const worker = create()
    const finish = (settle: () => void) => {
      clearTimeout(timer)
      worker.terminate()
      settle()
    }
    const timer = setTimeout(
      () => finish(() => reject(new DeadlineError(`Stopped after ${ms} ms. A pattern is too slow on this input.`))),
      ms
    )
    worker.onmessage = (event) => finish(() => resolve(event.data as T))
    worker.onerror = () => finish(() => reject(new Error('The preview could not run.')))
    worker.postMessage(message)
  })
}
