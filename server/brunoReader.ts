import fs from 'node:fs'
import path from 'node:path'
import type { BrunoInputFile } from '../src/lib/bruno/collection'

/** Reads the `.bru` files and `bruno.json` of a collection folder. Local files only, bounded, and never outside the folder. */
export const BRUNO_READ_LIMITS = { files: 2000, fileBytes: 2_000_000, totalBytes: 20_000_000 } as const
const SKIP_DIRS = new Set(['node_modules', '.git'])

export interface BrunoReadResult {
  files: BrunoInputFile[]
  /** Things that were not read, with the reason. */
  notes: string[]
}

export function readBrunoDirectory(root: string): BrunoReadResult {
  const realRoot = fs.realpathSync(root)
  const files: BrunoInputFile[] = []
  const notes: string[] = []
  let total = 0
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name)
      let real: string
      try {
        real = fs.realpathSync(full)
      } catch {
        notes.push(`${entry.name}: cannot be resolved`)
        continue
      }
      const relative = path.relative(realRoot, real)
      if (relative.startsWith('..') || path.isAbsolute(relative)) {
        notes.push(`${path.relative(realRoot, full).split(path.sep).join('/')}: points outside the collection folder and was not read`)
        continue
      }
      const stat = fs.statSync(real)
      if (stat.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(full)
        continue
      }
      const relPath = path.relative(realRoot, full).split(path.sep).join('/')
      if (!stat.isFile() || !(entry.name.endsWith('.bru') || relPath === 'bruno.json')) continue
      if (files.length >= BRUNO_READ_LIMITS.files) {
        notes.push(`${relPath}: more than ${BRUNO_READ_LIMITS.files} files, not read`)
        continue
      }
      if (stat.size > BRUNO_READ_LIMITS.fileBytes || total + stat.size > BRUNO_READ_LIMITS.totalBytes) {
        notes.push(`${relPath}: too large, not read`)
        continue
      }
      total += stat.size
      files.push({ path: relPath, text: fs.readFileSync(real, 'utf8') })
    }
  }
  walk(realRoot)
  return { files, notes }
}
