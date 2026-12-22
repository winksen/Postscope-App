/** Bounds for reading a Bruno collection folder, shared by the server reader and the browser reader. */
export const BRUNO_READ_LIMITS = { files: 2000, fileBytes: 2_000_000, totalBytes: 20_000_000 } as const

/** True for `.bru` files and `bruno.json`, except under `node_modules/` or `.git/`. */
export function isBrunoPath(relativePath: string): boolean {
  const segments = relativePath.split('/')
  if (segments.slice(0, -1).some((s) => s === 'node_modules' || s === '.git')) return false
  return relativePath.endsWith('.bru') || relativePath === 'bruno.json' || relativePath.endsWith('/bruno.json')
}
