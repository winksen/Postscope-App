/** Raised for a result that a newer request has replaced, or for a job that was cancelled. */
export class StaleJobError extends Error {
  constructor(message = 'A newer request replaced this one.') {
    super(message)
    this.name = 'StaleJobError'
  }
}

export function isStaleJob(error: unknown): boolean {
  return error instanceof StaleJobError || (error instanceof Error && error.name === 'StaleJobError')
}

export interface VersionedJobs<I, O> {
  /** Starts a job for the input and cancels the one before it. Only the newest job's promise can resolve. */
  submit: (input: I) => Promise<O>
  /** Cancels the running job, if any, so nothing it produces is used. */
  cancel: () => void
  /** The version of the newest submitted job. */
  readonly version: number
}

/**
 * Runs one job at a time for a changing input. Every job gets a version and an abort signal; when a newer job or a
 * cancellation arrives, the older job is aborted and its result is discarded even if it finishes anyway, so a slow
 * preview can never overwrite a newer plan.
 */
export function createVersionedJobs<I, O>(execute: (input: I, signal: AbortSignal, version: number) => Promise<O>): VersionedJobs<I, O> {
  let version = 0
  let controller: AbortController | null = null
  return {
    get version() {
      return version
    },
    submit(input) {
      controller?.abort()
      const mine = ++version
      const own = new AbortController()
      controller = own
      return execute(input, own.signal, mine).then(
        (result) => {
          if (mine !== version || own.signal.aborted) throw new StaleJobError()
          return result
        },
        (error) => {
          if (mine !== version || own.signal.aborted) throw new StaleJobError()
          throw error
        }
      )
    },
    cancel() {
      version += 1
      controller?.abort()
      controller = null
    },
  }
}
