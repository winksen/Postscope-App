import { spawn } from 'node:child_process'
import { expandInputs } from './inputs'

export const BATCH_LIMITS = { concurrency: 8, files: 2000, timeoutSeconds: 3600, outputBytes: 5_000_000 } as const

export interface BatchOptions {
  concurrency: number
  timeoutMs: number
  /** Options passed to every scan, e.g. `--fail-on warning`. */
  scanArgs: string[]
}

export interface FileOutcome {
  file: string
  status: 'passed' | 'failed' | 'error' | 'timeout' | 'cancelled'
  output: string
}

export type RunFile = (file: string, args: string[], signal: AbortSignal) => Promise<{ code: number | null; output: string }>

/** Each file is scanned in its own process, so one that hangs or exhausts memory can be ended on its own. */
export const scanProcess: RunFile = (file, args, signal) =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, [...process.execArgv, process.argv[1], 'scan', ...args, file], { signal })
    let output = ''
    const keep = (chunk: Buffer) => {
      if (output.length < BATCH_LIMITS.outputBytes) output += chunk.toString('utf8')
    }
    child.stdout.on('data', keep)
    child.stderr.on('data', keep)
    child.on('error', () => resolve({ code: null, output }))
    child.on('close', (code) => resolve({ code, output }))
  })

/** Runs the files with a fixed number at a time. Results keep the input order whatever finishes first. */
export async function runBatch(files: string[], options: BatchOptions, run: RunFile = scanProcess, cancel?: AbortSignal) {
  const outcomes: FileOutcome[] = files.map((file) => ({ file, status: 'cancelled', output: '' }))
  let next = 0
  const worker = async () => {
    while (next < files.length && !cancel?.aborted) {
      const index = next
      next += 1
      const timeout = AbortSignal.timeout(options.timeoutMs)
      const result = await run(files[index], options.scanArgs, cancel ? AbortSignal.any([timeout, cancel]) : timeout)
      const status = timeout.aborted
        ? 'timeout'
        : cancel?.aborted
          ? 'cancelled'
          : result.code === 0
            ? 'passed'
            : result.code === 1
              ? 'failed'
              : 'error'
      outcomes[index] = { file: files[index], status, output: result.output }
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(options.concurrency, files.length)) }, worker))
  return outcomes
}

/** 2 when anything could not be scanned, else 1 when a policy failed, else 0. */
export function batchExitCode(outcomes: readonly FileOutcome[]): number {
  if (outcomes.some((outcome) => outcome.status !== 'passed' && outcome.status !== 'failed')) return 2
  return outcomes.some((outcome) => outcome.status === 'failed') ? 1 : 0
}

export const BATCH_HELP = `Usage: postscope batch [--concurrency <1-8>] [--timeout <seconds>] <files, folders or globs> [-- scan options]
`

export async function batchCommand(argv: string[]): Promise<number> {
  const split = argv.indexOf('--')
  const own = split === -1 ? argv : argv.slice(0, split)
  const options: BatchOptions = { concurrency: 4, timeoutMs: 120_000, scanArgs: split === -1 ? [] : argv.slice(split + 1) }
  const inputs: string[] = []
  for (let i = 0; i < own.length; i += 1) {
    if (own[i] === '--concurrency') options.concurrency = Number(own[++i])
    else if (own[i] === '--timeout') options.timeoutMs = Number(own[++i]) * 1000
    else if (own[i].startsWith('-')) inputs.length = BATCH_LIMITS.files + 1
    else inputs.push(own[i])
  }
  const validConcurrency =
    Number.isInteger(options.concurrency) && options.concurrency >= 1 && options.concurrency <= BATCH_LIMITS.concurrency
  const validTimeout = options.timeoutMs >= 1000 && options.timeoutMs <= BATCH_LIMITS.timeoutSeconds * 1000
  const files = inputs.length && inputs.length <= BATCH_LIMITS.files ? expandInputs(inputs) : []
  if (!validConcurrency || !validTimeout || !files.length || files.length > BATCH_LIMITS.files) {
    process.stderr.write(BATCH_HELP)
    return 2
  }
  const cancel = new AbortController()
  process.once('SIGINT', () => cancel.abort())
  const outcomes = await runBatch(files, options, scanProcess, cancel.signal)
  for (const outcome of outcomes) process.stdout.write(`=== ${outcome.file}: ${outcome.status}\n${outcome.output}`)
  const count = (status: FileOutcome['status']) => outcomes.filter((outcome) => outcome.status === status).length
  process.stderr.write(
    `Batch: ${outcomes.length} file(s), ${count('passed')} passed, ${count('failed')} failed, ${count('error')} error, ${count('timeout')} timed out, ${count('cancelled')} cancelled\n`
  )
  return batchExitCode(outcomes)
}
