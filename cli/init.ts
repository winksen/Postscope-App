import fs from 'node:fs'
import path from 'node:path'
import { planSetup, type Gate, type Platform, type SetupPlan } from '../src/lib/onboarding'

export const INIT_HELP = `Usage: postscope init --platform <github|gitlab|azure> [--path <folder>] [--gate <critical|warning|info|none>]
                      [--no-code-scanning] [--write]

Previews the CI job and policy file. With --write they are created; an existing file is never replaced.
`

/** Returns what was printed and the exit code. */
export function runInit(argv: string[], version: string, root = process.cwd()): { code: number; output: string } {
  const answers = { platform: '' as Platform, path: 'collections', gate: 'critical' as Gate, codeScanning: true, version: `v${version}` }
  let write = false
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--platform') answers.platform = argv[++i] as Platform
    else if (arg === '--path') answers.path = argv[++i] ?? ''
    else if (arg === '--gate') answers.gate = argv[++i] as Gate
    else if (arg === '--no-code-scanning') answers.codeScanning = false
    else if (arg === '--write') write = true
    else return { code: 2, output: INIT_HELP }
  }
  let plan: SetupPlan
  try {
    plan = planSetup(answers)
  } catch (error) {
    return { code: 2, output: `Error: ${error instanceof Error ? error.message : String(error)}\n\n${INIT_HELP}` }
  }
  const lines: string[] = []
  for (const file of plan.files) {
    const target = path.join(root, file.path)
    if (!write) lines.push(`--- ${file.path}`, file.content)
    else if (fs.existsSync(target)) lines.push(`Kept ${file.path}: it already exists.`)
    else {
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.writeFileSync(target, file.content, { flag: 'wx' })
      lines.push(`Wrote ${file.path}`)
    }
  }
  lines.push(`Permissions: ${plan.permissions.join(', ')}`, `Secrets: ${plan.secrets.join(', ') || 'none needed'}`, ...plan.notes)
  return { code: 0, output: `${lines.join('\n')}\n` }
}
