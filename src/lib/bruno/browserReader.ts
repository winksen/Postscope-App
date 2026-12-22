import type { BrunoInputFile } from './collection'
import { BRUNO_READ_LIMITS, isBrunoPath } from './readLimits'

export interface BrowserFile {
  /** Relative path using `/`. */
  path: string
  size: number
  text(): Promise<string>
}

export interface BrowserReadResult {
  files: BrunoInputFile[]
  root: string
  notes: string[]
}

/** Reads the Bruno files of a picked folder in the browser, within the shared limits. */
export async function readBrunoFiles(files: readonly BrowserFile[]): Promise<BrowserReadResult> {
  const candidates = files.filter((f) => isBrunoPath(f.path)).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  const notes: string[] = []
  const configs = candidates
    .filter((f) => f.path === 'bruno.json' || f.path.endsWith('/bruno.json'))
    .sort((a, b) => a.path.split('/').length - b.path.split('/').length)
  const root = configs.length > 0 ? configs[0].path.slice(0, -'bruno.json'.length).replace(/\/$/, '') : ''
  const prefix = root ? `${root}/` : ''
  if (root) notes.push(`Collection found in ${root}`)
  const read: BrunoInputFile[] = []
  let total = 0
  const ordered = [
    ...candidates.filter((f) => f.path === `${prefix}bruno.json`),
    ...candidates.filter((f) => f.path !== `${prefix}bruno.json`),
  ]
  for (const f of ordered) {
    if (!f.path.startsWith(prefix)) continue
    const relPath = f.path.slice(prefix.length)
    if (read.length >= BRUNO_READ_LIMITS.files) {
      notes.push(`${relPath}: more than ${BRUNO_READ_LIMITS.files} files, not read`)
      continue
    }
    if (f.size > BRUNO_READ_LIMITS.fileBytes) {
      notes.push(`${relPath}: larger than ${BRUNO_READ_LIMITS.fileBytes / 1_000_000} MB, not read`)
      continue
    }
    if (total + f.size > BRUNO_READ_LIMITS.totalBytes) {
      notes.push(`${relPath}: would exceed ${BRUNO_READ_LIMITS.totalBytes / 1_000_000} MB in total, not read`)
      continue
    }
    total += f.size
    read.push({ path: relPath, text: await f.text() })
  }
  return { files: read, root, notes }
}
