import { parseBru, BRUNO_CAPABILITIES, BRUNO_SUPPORTED_VERSION, HTTP_METHODS, type BruBlock, type BruFile, type BruWarning } from './parse'
import { parseCollection } from '../parser'
import type { ParsedEnvironment } from '../environment'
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
  /** Environments with names and nonsecret values only. Secret variables are listed by name and have no value. */
  environments: BrunoEnvironment[]
}

export interface BrunoEnvironment {
  name: string
  file: string
  variables: Array<{ key: string; value: string }>
  /** Names declared in `vars:secret`. Their values come from a provider at run time and are never resolved here. */
  secrets: string[]
}

interface Scope {
  seq: number
  name?: string
  headers: Array<{ key: string; value: string; disabled: boolean }>
  auth?: Record<string, unknown>
  variables: Array<{ key: string; value: string }>
}

type Item = Record<string, unknown>
interface Folder {
  name: string
  scope?: Scope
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

function scopeOf(file: BruFile, warnings: BruWarning[]): Scope {
  const meta = Object.fromEntries((block(file, 'meta')?.entries ?? []).map((entry) => [entry.key, entry.value]))
  const modeEntry = block(file, 'auth')?.entries.find((entry) => entry.key === 'mode')
  const mode = modeEntry?.value ?? 'inherit'
  let auth = authFor(file, mode)
  if (!auth && mode !== 'inherit' && mode !== 'none') {
    warnings.push({
      file: file.path,
      line: modeEntry?.line ?? 1,
      block: 'auth',
      message: `Authentication mode ${mode} is not supported; it is analyzed as if it had none.`,
    })
    auth = { type: 'noauth' }
  }
  return {
    seq: Number(meta.seq) || 0,
    ...(meta.name ? { name: meta.name } : {}),
    headers: (block(file, 'headers')?.entries ?? []).map((entry) => ({ key: entry.key, value: entry.value, disabled: entry.disabled })),
    ...(auth ? { auth } : {}),
    variables: entriesOf(block(file, 'vars:pre-request') ?? block(file, 'vars')).map((entry) => ({ key: entry.key, value: entry.value })),
  }
}

function parseEnvironmentFile(file: BruFile): BrunoEnvironment {
  const name = file.path.replace(/^.*\//, '').replace(/[.]bru$/, '')
  return {
    name,
    file: file.path,
    variables: entriesOf(block(file, 'vars')).map((entry) => ({ key: entry.key, value: entry.value })),
    secrets: block(file, 'vars:secret')?.list ?? [],
  }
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
  const variables = entriesOf(block(file, 'vars:pre-request') ?? block(file, 'vars'))
  const item: Item = {
    name,
    request,
    ...(variables.length ? { variable: variables.map((entry) => ({ key: entry.key, value: entry.value })) } : {}),
    ...(events.length ? { event: events } : {}),
  }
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

  let rootScope: Scope | undefined
  const environments: BrunoEnvironment[] = []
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
    const file = parseBru(input.path, input.text)
    warnings.push(...file.warnings)
    if (input.path === 'collection.bru') {
      rootScope = scopeOf(file, warnings)
      continue
    }
    if (input.path.endsWith('/folder.bru')) {
      folderOf(input.path.replace(/[/]folder[.]bru$/, '')).scope = scopeOf(file, warnings)
      continue
    }
    if (input.path.startsWith('environments/')) {
      environments.push(parseEnvironmentFile(file))
      continue
    }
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
  const sourceMap: Record<string, BrunoSource> = {}
  // Precedence, highest first: request, folder (nearest first), collection. A header set lower down replaces one with the same name.
  const merge = (inherited: Scope['headers'], own: Scope['headers']) => {
    const names = new Set(own.map((header) => header.key.toLowerCase()))
    return [...inherited.filter((header) => !names.has(header.key.toLowerCase())), ...own]
  }
  const build = (folder: Folder, pointer: string, inherited: Scope['headers']): Item[] => {
    const ordered = [...folder.children].sort((a, b) => {
      if (a.kind === 'folder' && b.kind === 'folder')
        return (a.folder.scope?.seq ?? 0) - (b.folder.scope?.seq ?? 0) || a.folder.name.localeCompare(b.folder.name)
      if (a.kind !== b.kind) return a.kind === 'folder' ? -1 : 1
      if (a.kind === 'request' && b.kind === 'request') return a.seq - b.seq || a.name.localeCompare(b.name)
      return 0
    })
    return ordered.map((child, index) => {
      const here = `${pointer}/item/${index}`
      if (child.kind === 'request') {
        sourceMap[here] = child.source
        const request = child.item.request as { header: Scope['headers'] }
        const own = request.header.map((header) => ({ key: header.key, value: header.value, disabled: header.disabled === true }))
        request.header = merge(inherited, own).map((header) => ({
          key: header.key,
          value: header.value,
          ...(header.disabled ? { disabled: true } : {}),
        })) as never
        return child.item
      }
      const scope = child.folder.scope
      const headers = merge(inherited, scope?.headers ?? [])
      return {
        name: scope?.name || child.folder.name,
        ...(scope?.auth ? { auth: scope.auth } : {}),
        ...(scope?.variables.length ? { variable: scope.variables } : {}),
        item: build(child.folder, here, headers),
      }
    })
  }
  const items = build(root, '', rootScope?.headers ?? [])
  const postman = {
    info: { name, schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' },
    ...(rootScope?.auth ? { auth: rootScope.auth } : {}),
    ...(rootScope?.variables.length ? { variable: rootScope.variables } : {}),
    item: items,
  }
  return { name, postman, sourceMap, warnings, skippedFiles, environments }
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
  /** Name of the Bruno environment to select (the file name without `.bru`). Without it the first environment is used. */
  environment?: string
}

/** Bruno variable precedence, highest first, as documented for version 1. Used to explain which value applies. */
export const BRUNO_VARIABLE_PRECEDENCE = ['runtime', 'request', 'folder', 'environment', 'collection'] as const

/** Environments as the shared analysis reads them. A secret variable has no value: it is unknown, not empty. */
export function toParsedEnvironments(environments: readonly BrunoEnvironment[]): ParsedEnvironment[] {
  return environments.map((environment) => ({
    kind: 'environment',
    name: environment.name,
    variables: [
      ...environment.variables.map((variable) => ({ key: variable.key, value: variable.value, type: 'default', enabled: true })),
      ...environment.secrets
        .filter((name) => !environment.variables.some((variable) => variable.key === name))
        .map((name) => ({ key: name, value: '', type: 'secret', enabled: true })),
    ],
  }))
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
    const environments = toParsedEnvironments(collection.environments)
    if (environments.length) {
      parsed.environments = environments
      const wanted = (json as BrunoAdapterInput).environment
      const index = wanted ? environments.findIndex((environment) => environment.name === wanted) : 0
      if (index === -1) parsed.parseWarnings.push(`The Bruno environment ${wanted} was not found; no environment is selected.`)
      else parsed.activeEnvironment = index
    }
    const result: AdapterResult = { adapter: brunoAdapterInfo, parsed, warnings: parsed.parseWarnings }
    return result
  },
}
