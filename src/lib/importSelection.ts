import { readBrunoFiles, type BrowserFile } from './bruno/browserReader'
import { isBrunoPath } from './bruno/readLimits'
import { detectEnvironmentKind, isCollectionJson } from './environment'
import { detectFile, detectFolder, type Detection } from './formatDetect'
import { checkInputBytes, checkInputText, INPUT_LIMITS, utf8ByteLength } from './inputLimits'
import { describeAnalysisError } from './analyzeCollection'
import type { LoadedInput } from './loadedInput'
import type { LoggingMode } from './parseLoggingMode'

export type ImportDecision =
  | {
      kind: 'input'
      input: LoadedInput
      notes: string[]
      /** Two Postman collections were given: the older one (the first file). `input` holds the newer one, which is opened. */
      olderRaw?: string
    }
  | { kind: 'choose'; options: Array<{ label: string; input: LoadedInput }> }
  | { kind: 'openapi'; text: string; name: string }
  | { kind: 'refused'; title: string; message: string }

export const BRUNO_UPLOAD_REFUSAL =
  'This deployment requires every collection to be uploaded, and Bruno collections cannot be uploaded yet. Use a Postman export or ask your administrator.'

const refused = (title: string, message: string): ImportDecision => ({ kind: 'refused', title, message })
const isCandidatePath = (path: string) => /\.(json|ya?ml)$/i.test(path)
const POSTMAN_NAME = /postman_(collection|environment|globals)/i
/** Never read inside dependency, repository or other dot directories. */
const inIgnoredDirectory = (path: string) =>
  path
    .split('/')
    .slice(0, -1)
    .some((s) => s === 'node_modules' || s.startsWith('.'))
const baseName = (path: string) => path.slice(path.lastIndexOf('/') + 1)

interface Classified {
  collections: Array<{ name: string; text: string }>
  environments: string[]
  openapi: Array<{ name: string; text: string }>
  /**
   * `.json` files that are not valid JSON, with the detector's message. The Postman import has always analyzed such a
   * file as a collection, so alone it still fails with the parser's own message.
   */
  invalidJson: Array<{ name: string; text: string; message: string }>
  /** Files that are neither a collection nor an environment: ignored next to a collection, as they always were. */
  stray: Array<{ name: string; detection: Detection }>
  /** A limit refusal found while reading. */
  limit: string | null
}

/** Classifies the JSON and YAML files with the same rules the Postman import has always used. */
async function classify(files: readonly BrowserFile[], hasBruno: boolean): Promise<Classified> {
  const out: Classified = { collections: [], environments: [], openapi: [], invalidJson: [], stray: [], limit: null }
  for (const f of files) {
    const name = baseName(f.path)
    if (hasBruno && (f.size === 0 || f.size > INPUT_LIMITS.collectionBytes)) continue
    const sizeRefusal = checkInputBytes(f.size, 'collection', name)
    if (sizeRefusal) {
      out.limit ??= describeAnalysisError(sizeRefusal)
      continue
    }
    const text = await f.text()
    // Size in bytes and nesting are checked before any parsing, for every file, as the Postman import always did.
    const textRefusal = checkInputText(text, 'collection', name)
    if (textRefusal) {
      out.limit ??= describeAnalysisError(textRefusal)
      continue
    }
    let json: unknown = null
    try {
      json = JSON.parse(text) as unknown
    } catch {
      // Not JSON: YAML or text, which the detector names.
    }
    if (json !== null) {
      if (detectEnvironmentKind(json, name)) {
        if (utf8ByteLength(text) > INPUT_LIMITS.environmentBytes) {
          out.limit ??= `${name} is larger than ${INPUT_LIMITS.environmentBytes / 1_000_000} MB.`
          continue
        }
        out.environments.push(text)
        continue
      }
      if (isCollectionJson(json)) {
        out.collections.push({ name, text })
        continue
      }
    }
    const detection = detectFile(name, text)
    if (detection.format === 'openapi' && detection.supported) out.openapi.push({ name, text })
    else if (json === null && /\.json$/i.test(name)) out.invalidJson.push({ name, text, message: detection.message })
    else out.stray.push({ name, detection })
  }
  return out
}

/**
 * The refusal for files that are not a collection. Plain JSON and old Postman v1 files keep the words the Postman import
 * has always used; formats it never recognized (Insomnia, HAR, Swagger, YAML) get the detector's message.
 */
function strayRefusal({ name, detection }: { name: string; detection: Detection }): ImportDecision {
  const plainJson = /\.json$/i.test(name) && (detection.format === 'unknown' || /Postman/.test(detection.looksLike))
  if (plainJson) return refused('Not a Postman file', `${name} is neither a collection nor an environment export.`)
  return refused('Not a supported file', detection.message)
}

/**
 * Decides what an import is before anything is analyzed. Postman rules are kept: at most two collections (the first is the
 * older one), environment and globals files alongside. A folder with a Bruno collection and Postman exports is never decided
 * silently: the person chooses.
 */
export async function decideImport(files: readonly BrowserFile[], loggingMode: LoggingMode): Promise<ImportDecision> {
  const brunoPaths = files.filter((f) => isBrunoPath(f.path)).map((f) => f.path)
  const hasBruno = detectFolder(brunoPaths).format === 'bruno-collection'
  // Next to a Bruno collection only files named like Postman exports are read; other JSON there is not a collection candidate.
  const others = files.filter(
    (f) =>
      !isBrunoPath(f.path) && isCandidatePath(f.path) && !inIgnoredDirectory(f.path) && (!hasBruno || POSTMAN_NAME.test(baseName(f.path)))
  )
  const found = await classify(others, hasBruno)
  const notes: string[] = []

  if (found.limit) return refused('Import refused', found.limit)

  if (hasBruno) {
    const bruno = async (): Promise<{ input: LoadedInput; notes: string[] } | null> => {
      const read = await readBrunoFiles(files)
      if (read.files.length === 0) return null
      const config = read.files.find((f) => f.path === 'bruno.json')
      let name = ''
      try {
        const parsed = config ? (JSON.parse(config.text) as { name?: unknown }) : null
        if (parsed && typeof parsed.name === 'string') name = parsed.name
      } catch {
        // A broken bruno.json is reported by the adapter.
      }
      name ||= baseName(read.root) || 'Bruno collection'
      return { input: { format: 'bruno', name, files: read.files }, notes: read.notes }
    }
    const postmanInputs = found.collections.map((c) => ({
      label: `Postman collection (${c.name})`,
      input: { format: 'postman', rawJson: c.text, environments: found.environments } as LoadedInput,
    }))
    if (loggingMode === 'on') {
      if (postmanInputs.length === 0) return refused('Bruno needs a different deployment', BRUNO_UPLOAD_REFUSAL)
      notes.push('The Bruno collection was not read: ' + BRUNO_UPLOAD_REFUSAL)
    } else {
      const read = await bruno()
      if (!read) return refused('Nothing to read', 'No Bruno request files could be read from this folder.')
      if (postmanInputs.length === 0) {
        if (found.openapi.length > 0) read.notes.push(`${found.openapi[0].name}: an OpenAPI file in the folder was not opened`)
        return { kind: 'input', input: read.input, notes: read.notes }
      }
      return {
        kind: 'choose',
        options: [
          { label: `Bruno collection (${read.input.format === 'bruno' ? read.input.name : ''})`, input: read.input },
          ...postmanInputs,
        ],
      }
    }
  }

  const { environments, openapi, invalidJson, stray } = found
  // A file that is not valid JSON must not change which collection is analyzed without saying so.
  if (invalidJson.length > 0 && found.collections.length > 0)
    return refused('A file could not be read', `${invalidJson[0].name} was not read, so nothing was imported. ${invalidJson[0].message}`)
  // Alone, invalid JSON is analyzed as a collection, as it always was, so the import fails with the parser's message.
  const collections = found.collections.length > 0 ? found.collections : invalidJson
  if (collections.length === 0 && stray.length === 0) {
    if (openapi.length > 0 && environments.length === 0) return { kind: 'openapi', text: openapi[0].text, name: openapi[0].name }
    if (environments.length > 0)
      return refused('Add a collection', 'Environment and globals files are analyzed together with a Postman collection.')
    if (files.length === 0) return refused('Nothing to import', 'No files were given.')
    return refused('Not a supported folder', detectFolder(files.map((f) => f.path)).message)
  }
  if (collections.length > 2)
    return refused(
      'Add at most two collections',
      'Drop one collection, or two to compare them (older first), together with any environment or globals files.'
    )
  if (collections.length === 0) {
    if (openapi.length > 0 && environments.length === 0) return { kind: 'openapi', text: openapi[0].text, name: openapi[0].name }
    return strayRefusal(stray[0])
  }
  if (collections.length === 2) {
    notes.push('Comparing two collections: the first file is the older version, the second one is opened.')
    return {
      kind: 'input',
      input: { format: 'postman', rawJson: collections[1].text, environments },
      notes,
      olderRaw: collections[0].text,
    }
  }
  return { kind: 'input', input: { format: 'postman', rawJson: collections[0].text, environments }, notes }
}
