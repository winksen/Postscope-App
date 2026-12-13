// Fails on a high or critical advisory in any dependency, runtime or build, unless docs/advisory-exceptions.json holds
// an exception for it that names an owner and a reason and has not expired.
//   npm run audit:all
import { execSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

export function blockingAdvisories(report, exceptions, today) {
  const invalid = exceptions.filter(
    (entry) => !entry.id || !entry.owner || !entry.reason || !/^\d{4}-\d{2}-\d{2}$/.test(entry.expires ?? '')
  )
  if (invalid.length) throw new Error('every advisory exception needs id, owner, reason and expires (YYYY-MM-DD)')
  const excused = new Set(exceptions.filter((entry) => entry.expires >= today).map((entry) => entry.id))
  const blocking = new Map()
  for (const [name, vulnerability] of Object.entries(report.vulnerabilities ?? {}))
    for (const advisory of vulnerability.via) {
      if (typeof advisory !== 'object' || !['high', 'critical'].includes(advisory.severity)) continue
      const id = advisory.url?.split('/').pop() ?? String(advisory.source)
      if (!excused.has(id)) blocking.set(id, `${advisory.severity} ${name}: ${advisory.title} (${id})`)
    }
  return [...blocking.values()]
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  let output
  try {
    output = execSync('npm audit --json', { encoding: 'utf8', maxBuffer: 20_000_000 })
  } catch (error) {
    // npm exits non zero when it finds anything; the report is still on stdout.
    output = error.stdout
  }
  const report = JSON.parse(output)
  // No report at all (offline, registry error) is a failure, not a pass.
  if (!report.vulnerabilities) throw new Error(`npm audit returned no report: ${report.message ?? 'unknown error'}`)
  const exceptions = JSON.parse(readFileSync(new URL('../docs/advisory-exceptions.json', import.meta.url), 'utf8'))
  const blocking = blockingAdvisories(report, exceptions, new Date().toISOString().slice(0, 10))
  for (const line of blocking) console.error(line)
  console.log(blocking.length ? `${blocking.length} blocking advisory(ies)` : 'no blocking advisory')
  process.exitCode = blocking.length ? 1 : 0
}
