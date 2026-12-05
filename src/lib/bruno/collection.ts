import { parseBru, BRUNO_CAPABILITIES, BRUNO_SUPPORTED_VERSION, HTTP_METHODS, type BruBlock, type BruFile, type BruWarning } from './parse'
import { parseCollection } from '../parser'
import { adapterGaps, type AdapterInfo, type AdapterResult, type FormatAdapter } from '../formatAdapter'

/**
 * Reads a Bruno collection from its files (paths relative to the collection root) and presents it to the analysis as the
 * normalized collection the Postman parser produces, so every existing check runs unchanged. Scripts are never run and secret
 * provider values are never resolved. Each analyzed request is mapped back to the file and line it came from.
 */
export interface BrunoInputFile {
  path: string
  text: string
}

export interface BrunoSource {
  file: string
  line: number
}

export interface BrunoCollection {
  name: string
  /** The Postman style collection handed to the shared parser. */
  postman: Record<string, unknown>
  /** Item JSON pointer (`/item/0/item/1`) to where the request is written. */
  sourceMap: Record<string, BrunoSource>
  warnings: BruWarning[]
  /** Folder and environment files that exist but are not applied yet; named so nothing is silently dropped. */
  skippedFiles: string[]
}

type Item = Record<string, unknown>
interface Folder {
  name: string
  children: Array<{ kind: 'folder'; folder: Folder } | { kind: 'request'; seq: number; name: string; item: Item; source: BrunoSource }>
}

const entriesOf = (block?: BruBlock) => (block?.entries ?? []).filter((entry) => !entry.disabled)
const block = (file: BruFile, name: string) => file.blocks.find((candidate) => candidate.name === name)

function authFor(file: BruFile, mode: string): Record<string, unknown> | undefined {
  if (mode === 'none') return { type: 'noauth' }
  if (mode === 'inherit' || mode === '') return undefined
  const params = Object.fromEntries(entriesOf(block(file, `auth:${mode}`)).map((entry) => [entry.key, entry.value]))
  if (mode === 'bearer') return { type: 'bearer', bearer: [{ key: 'token', value: params.token ?? '', type: 'string' }] }
  if (mode === 'basic')
    return {
      type: 'basic',
      basic: [
        { key: 'username', value: params.username ?? '', type: 'string' },
        { key: 'password', value: params.password ?? '', type: 'string' },
      ],
    }
  if (mode === 'apikey')
    return {
      type: 'apikey',
      apikey: [
        { key: 'key', value: params.key ?? '', type: 'string' },
        { key: 'value', value: params.value ?? '', type: 'string' },
        { key: 'in', value: params.placement === 'queryparams' ? 'query' : 'header', type: 'string' },
      ],
    }
  return undefined
}

function bodyFor(file: BruFile, mode: string): Record<string, unknown> | undefined {
  if (mode === 'json' || mode === 'text' || mode === 'xml') {
    const text = block(file, `body:${mode}`)?.text
    return text === undefined ? undefined : { mode: 'raw', raw: text, options: { raw: { language: mode } } }
  }
  if (mode === 'form-urlencoded')
    return {
      mode: 'urlencoded',
      urlencoded: entriesOf(block(file, 'body:form-urlencoded')).map((entry) => ({ key: entry.key, value: entry.value })),
    }
  if (mode === 'multipart-form')
    return {
      mode: 'formdata',
      formdata: entriesOf(block(file, 'body:multipart-form')).map((entry) => ({ key: entry.key, value: entry.value, type: 'text' })),
    }
  return undefined
}

function requestFrom(file: BruFile, warnings: BruWarning[]): { name: string; seq: number; item: Item; source: BrunoSource } | null {
  const meta = block(file, 'meta')
  const verb = file.blocks.find((candidate) => HTTP_METHODS.includes(candidate.name))
  if (!verb) return null
  const entries = Object.fromEntries(verb.entries.map((entry) => [entry.key, entry.value]))
  const name =
    Object.fromEntries((meta?.entries ?? []).map((entry) => [entry.key, entry.value])).name ||
    file.path.replace(/^.*\//, '').replace(/\.bru$/, '')
  const seq = Number(Object.fromEntries((meta?.entries ?? []).map((entry) => [entry.key, entry.value])).seq) || 0
  const request: Record<string, unknown> = {
    method: verb.name.toUpperCase(),
    url: entries.url ?? '',
    header: (block(file, 'headers')?.entries ?? []).map((entry) => ({
      key: entry.key,
      value: entry.value,
      ...(entry.disabled ? { disabled: true } : {}),
    })),
  }
  const auth = authFor(file, entries.auth ?? 'none')
  if (auth) request.auth = auth
  else if ((entries.auth ?? '') !== 'inherit' && entries.auth && !['none', ''].includes(entries.auth)) {
    warnings.push({
      file: file.path,
      line: verb.startLine,
      block: verb.name,
      message: `Authentication mode ${entries.auth} is not supported; the request is analyzed as if it had none.`,
    })
    request.auth = { type: 'noauth' }
  }
  const body = bodyFor(file, entries.body ?? 'none')
  if (body) request.body = body
  else if (entries.body && !['none', ''].includes(entries.body))
    warnings.push({
      file: file.path,
      line: verb.startLine,
      block: verb.name,
      message: `Body mode ${entries.body} is not supported and the body was not analyzed.`,
    })
  const docs = block(file, 'docs')?.text
  if (docs) request.description = docs
  const query = entriesOf(block(file, 'params:query'))
  if (query.length && typeof request.url === 'string' && !request.url.includes('?'))
    request.url = `${request.url}?${query.map((entry) => `${entry.key}=${entry.value}`).join('&')}`
  const events: Item[] = []
  const pre = block(file, 'script:pre-request')?.text
  if (pre) events.push({ listen: 'prerequest', script: { type: 'text/javascript', exec: pre.split('\n') } })
  const post = [block(file, 'script:post-response')?.text, block(file, 'tests')?.text].filter(Boolean).join('\n')
  if (post) events.push({ listen: 'test', script: { type: 'text/javascript', exec: post.split('\n') } })
  const variables = block(file, 'vars:pre-request') ?? block(file, 'vars')
  if (variables?.entries.length)
    warnings.push({
      file: file.path,
      line: variables.startLine,
      block: variables.name,
      message: 'Request variables were read but are not applied to the analysis.',
    })
  const item: Item = { name, request, ...(events.length ? { event: events } : {}) }
  return { name, seq, item, source: { file: file.path, line: verb.startLine } }
}

export function parseBrunoCollection(files: readonly BrunoInputFile[]): BrunoCollection {
  const warnings: BruWarning[] = []
  const skippedFiles: string[] = []
  let name = 'Bruno collection'
  const config = files.find((file) => file.path === 'bruno.json')
  if (config) {
    try {
      const parsed = JSON.parse(config.text) as { name?: unknown; version?: unknown }
      if (typeof parsed.name === 'string' && parsed.name) name = parsed.name
      if (String(parsed.version ?? '') !== BRUNO_SUPPORTED_VERSION)
        warnings.push({
          file: 'bruno.json',
          line: 1,
          block: '',
          message: `bruno.json version ${String(parsed.version ?? 'missing')} is not the supported version ${BRUNO_SUPPORTED_VERSION}; the result may be incomplete.`,
        })
    } catch {
      warnings.push({ file: 'bruno.json', line: 1, block: '', message: 'bruno.json is not valid JSON.' })
    }
  } else
    warnings.push({
      file: '',
      line: 0,
      block: '',
      message: 'bruno.json was not found; the folder is read as a Bruno collection without its settings.',
    })

  const root: Folder = { name, children: [] }
  const folders = new Map<string, Folder>([['', root]])
  const folderOf = (directory: string): Folder => {
    const existing = folders.get(directory)
    if (existing) return existing
    const parts = directory.split('/')
    const parent = folderOf(parts.slice(0, -1).join('/'))
    const created: Folder = { name: parts[parts.length - 1], children: [] }
    parent.children.push({ kind: 'folder', folder: created })
    folders.set(directory, created)
    return created
  }
  for (const input of [...files].sort((a, b) => a.path.localeCompare(b.path))) {
    if (!input.path.endsWith('.bru')) continue
    if (input.path === 'collection.bru' || input.path.endsWith('/folder.bru') || input.path.startsWith('environments/')) {
      skippedFiles.push(input.path)
      continue
    }
    const file = parseBru(input.path, input.text)
    warnings.push(...file.warnings)
    const made = requestFrom(file, warnings)
    if (!made) {
      warnings.push({ file: input.path, line: 1, block: '', message: 'The file has no HTTP request block and was not analyzed.' })
      continue
    }
    for (const entry of file.blocks)
      if (entry.name === 'body:graphql')
        warnings.push({ file: input.path, line: entry.startLine, block: entry.name, message: 'GraphQL requests are not analyzed.' })
    folderOf(input.path.includes('/') ? input.path.replace(/\/[^/]*$/, '') : '').children.push({ kind: 'request', ...made })
  }
  for (const path of skippedFiles)
    warnings.push({ file: path, line: 1, block: '', message: 'This file is not applied to the analysis yet.' })

  const sourceMap: Record<string, BrunoSource> = {}
  const build = (folder: Folder, pointer: string): Item[] => {
    const ordered = [...folder.children].sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'folder' ? -1 : 1
      if (a.kind === 'request' && b.kind === 'request') return a.seq - b.seq || a.name.localeCompare(b.name)
      return (a.kind === 'folder' ? a.folder.name : '').localeCompare(b.kind === 'folder' ? b.folder.name : '')
    })
    return ordered.map((child, index) => {
      const here = `${pointer}/item/${index}`
      if (child.kind === 'request') {
        sourceMap[here] = child.source
        return child.item
      }
      return { name: child.folder.name, item: build(child.folder, here) }
    })
  }
  const items = build(root, '')
  const postman = { info: { name, schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' }, item: items }
  return { name, postman, sourceMap, warnings, skippedFiles }
}

export const brunoAdapterInfo: AdapterInfo = {
  id: 'bruno',
  name: 'Bruno collection',
  formats: [`Bruno .bru files with bruno.json version "${BRUNO_SUPPORTED_VERSION}"`],
  capabilities: BRUNO_CAPABILITIES.capabilities,
  notes: BRUNO_CAPABILITIES.notes,
}

/** Input to the adapter: the files of the collection folder. */
export interface BrunoAdapterInput {
  format: 'bruno'
  files: BrunoInputFile[]
}

export const brunoAdapter: FormatAdapter = {
  info: brunoAdapterInfo,
  detect(json) {
    return (
      typeof json === 'object' &&
      json !== null &&
      (json as { format?: unknown }).format === 'bruno' &&
      Array.isArray((json as { files?: unknown }).files)
    )
  },
  parse(json) {
    const collection = parseBrunoCollection((json as BrunoAdapterInput).files)
    const messages = collection.warnings.map((warning) =>
      `${warning.file}${warning.line ? `:${warning.line}` : ''} ${warning.message}`.trim()
    )
    const gaps = adapterGaps(brunoAdapterInfo)
    const parsed = parseCollection(collection.postman)
    parsed.parseWarnings = [...(parsed.parseWarnings ?? []), ...messages, ...gaps]
    const result: AdapterResult = { adapter: brunoAdapterInfo, parsed, warnings: parsed.parseWarnings }
    return result
  },
}
