/**
 * Subprocess helpers shared by the test runner and the tests that start the compiled CLI or server.
 *
 * `childEnv` keeps the variables a child process needs on every supported platform (Windows needs SystemRoot and
 * friends to start sockets, resolve DNS and find temp folders) without leaking the rest of the parent environment.
 * `runBounded` always ends: a child that outlives its time limit is killed together with its process tree and the
 * result says so, with a diagnostic that names the platform, the command and the limit.
 */
import { spawn, spawnSync } from 'node:child_process'
import os from 'node:os'

const KEEP = [
  'PATH',
  'Path',
  'PATHEXT',
  'SystemRoot',
  'SYSTEMROOT',
  'windir',
  'ComSpec',
  'TEMP',
  'TMP',
  'TMPDIR',
  'HOME',
  'USERPROFILE',
  'LANG',
]

export function childEnv(extra = {}, base = process.env) {
  const env = {}
  for (const key of KEEP) if (base[key] !== undefined) env[key] = base[key]
  return { ...env, ...extra }
}

export function diagnostics(command, args, limitMs) {
  return `${command} ${args.join(' ')} (limit ${limitMs} ms; ${process.platform} ${process.arch}, Node ${process.version}, ${os.cpus().length} CPUs)`
}

function killTree(child) {
  if (child.pid === undefined) return
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore' })
  else child.kill('SIGKILL')
}

/** Runs a command to its end or to `timeoutMs`, whichever comes first. Resolves, never throws on a timeout. */
export function runBounded(command, args, { timeoutMs = 120_000, env = childEnv(), cwd, stdio = 'pipe' } = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { env, cwd, stdio })
    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', (chunk) => (stdout += chunk))
    child.stderr?.on('data', (chunk) => (stderr += chunk))
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      killTree(child)
    }, timeoutMs)
    child.on('error', (error) => {
      clearTimeout(timer)
      resolve({ status: null, timedOut, stdout, stderr: `${stderr}${error.message}`, diagnostic: diagnostics(command, args, timeoutMs) })
    })
    child.on('close', (status) => {
      clearTimeout(timer)
      const diagnostic = diagnostics(command, args, timeoutMs)
      resolve({
        status: timedOut ? null : status,
        timedOut,
        stdout,
        stderr: timedOut ? `${stderr}\nTimed out after ${timeoutMs} ms and was stopped: ${diagnostic}` : stderr,
        diagnostic,
      })
    })
  })
}
