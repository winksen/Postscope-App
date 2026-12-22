import type { BrowserFile } from './bruno/browserReader'

const fromFile = (path: string, file: File): BrowserFile => ({ path, size: file.size, text: () => file.text() })

/**
 * Removes the name of the folder the person picked from every path, so paths are relative to that folder. Its name is
 * not part of the collection: a picked folder named like `.config` must not hide everything inside it.
 */
function relativeToPickedFolder(paths: readonly string[]): string[] {
  const first = paths.map((p) => (p.includes('/') ? p.slice(0, p.indexOf('/')) : null))
  const root = first[0]
  if (!root || first.some((segment) => segment !== root)) return [...paths]
  return paths.map((p) => p.slice(root.length + 1))
}

/** Files chosen with a folder input (`webkitdirectory`) or a plain file input, with paths relative to the picked folder. */
export function toBrowserFiles(list: FileList | readonly File[]): BrowserFile[] {
  const files = Array.from(list)
  const paths = relativeToPickedFolder(files.map((file) => (file.webkitRelativePath || file.name).replace(/\\/g, '/')))
  return files.map((file, index) => fromFile(paths[index], file))
}

function readAllEntries(directory: FileSystemDirectoryEntry): Promise<FileSystemEntry[]> {
  const reader = directory.createReader()
  const all: FileSystemEntry[] = []
  return new Promise((resolve, reject) => {
    // A directory reader returns its entries in batches; an empty batch means the end.
    const next = () =>
      reader.readEntries((batch) => {
        if (batch.length === 0) resolve(all)
        else {
          all.push(...batch)
          next()
        }
      }, reject)
    next()
  })
}

const entryFile = (entry: FileSystemFileEntry) => new Promise<File>((resolve, reject) => entry.file(resolve, reject))

async function walk(entry: FileSystemEntry, out: Array<{ path: string; file: File }>): Promise<void> {
  if (entry.isFile) {
    out.push({ path: entry.fullPath.replace(/^\/+/, ''), file: await entryFile(entry as FileSystemFileEntry) })
    return
  }
  if (!entry.isDirectory) return
  for (const child of await readAllEntries(entry as FileSystemDirectoryEntry)) {
    // Dependency, repository and other dot directories are never read; the dropped folder itself is walked whatever its name.
    if (child.isDirectory && isSkippedDirectory(child.name)) continue
    await walk(child, out)
  }
}

/** `node_modules` and dot directories such as `.git`, which a collection folder never needs. */
export const isSkippedDirectory = (name: string) => name === 'node_modules' || name.startsWith('.')

/** True when a drop holds at least one folder. Must be called during the drop event. */
export function dropHasFolder(items: DataTransferItemList): boolean {
  return Array.from(items).some((item) => item.kind === 'file' && item.webkitGetAsEntry()?.isDirectory === true)
}

/**
 * Walks dropped files and folders into `BrowserFile[]`. The entries are taken before the first `await`, because the
 * browser empties the drop data once the drop event returns. A single dropped folder gives paths relative to it.
 */
export async function entriesToBrowserFiles(items: DataTransferItemList): Promise<BrowserFile[]> {
  const entries = Array.from(items)
    .filter((item) => item.kind === 'file')
    .map((item) => item.webkitGetAsEntry())
    .filter((entry): entry is FileSystemEntry => entry !== null)
  const found: Array<{ path: string; file: File }> = []
  for (const entry of entries) await walk(entry, found)
  const single = entries.length === 1 && entries[0].isDirectory ? `${entries[0].name}/` : null
  return found.map(({ path, file }) => fromFile(single && path.startsWith(single) ? path.slice(single.length) : path, file))
}
