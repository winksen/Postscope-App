import type { PostmanAuth, PostmanCollection } from '../types/postman'
import { detectRequestProtocol, type RequestProtocol } from './requestProtocol'
import { getAuthEntries, isInheritedAuth, normalizeAuthType, type AuthEntry } from './authSchemes'
import { extractVariableNames } from './variables'
import { MAX_DESCRIPTION_LENGTH } from './descriptions'
import { itemPointer } from './jsonPositions'
import type { ParsedEnvironment } from './environment'
import type { IdentityProfile } from './iam/types'

export type { RequestProtocol }

/** Where a request's effective auth comes from. Postman inherits auth from parent folders and the collection. */
export type AuthSource = 'request' | 'folder' | 'collection' | 'none'

export interface KeyValue {
  key: string
  value: string
}

export interface ParsedSavedResponse {
  name: string
  /** HTTP status code of the saved example, when the export has one. */
  code?: number
  headers: KeyValue[]
  /** Truncated body text, kept only for scanning. */
  body?: string
  requestHeaders: KeyValue[]
  /** Disabled headers of the saved request. They still ship in the export, so they are audited. */
  disabledRequestHeaders?: KeyValue[]
  requestUrl?: string
  /** Query parameters of the saved request (kept for scanning). */
  requestQuery?: KeyValue[]
  /** Truncated body text of the saved request (raw text, or form fields as `key=value` pairs). */
  requestBody?: string
  requestAuthType?: string
  requestAuthFields?: AuthEntry[]
  /** Cookies Postman stored with the example (`cookie` array). Values are not kept, only the name and the security flags. */
  cookies?: Array<{ name: string; secure?: boolean; httpOnly?: boolean; sameSite?: string }>
}

export interface ParsedRequest {
  id: string
  name: string
  method: string
  protocol: RequestProtocol
  url: string
  /** Index path through nested Postman item arrays back to the raw collection item. */
  itemPath: number[]
  /** JSON pointer of the raw item (`/item/0/item/3`), for locating evidence in the exported file. */
  pointer: string
  folderPath: string[]
  /** Effective auth type, including auth inherited from folders or the collection. */
  auth: string
  /** Present when the effective Postman auth type is basic (username/password fields). */
  basicAuth?: { username: string; password: string }
  headers: Array<{ key: string; value: string }>
  /** Headers switched off in Postman. They are not sent but still ship in the export. */
  disabledHeaders?: KeyValue[]
  bodyRaw?: string
  /** True when `bodyRaw` was cut to the first 64 KB for display (see `compactResult.ts`); findings used the full text. */
  bodyTruncated?: boolean
  /** Length of the full body in characters, set together with `bodyTruncated`. */
  bodySize?: number
  hasDescription: boolean
  authSource?: AuthSource
  /** Item path of the request or folder that owns the effective auth; `[]` means collection level. */
  authOwnerPath?: number[]
  /** Entries of the effective auth helper (all types except basic). */
  authFields?: AuthEntry[]
  queryParams?: KeyValue[]
  /** Path variables (`:id` segments) from `url.variable`. */
  pathVariables?: KeyValue[]
  /** Query params switched off in Postman (kept in `url.query`, absent from `url.raw`). */
  disabledQueryParams?: KeyValue[]
  bodyMode?: string
  /** Text fields of urlencoded / form-data bodies. */
  bodyFields?: KeyValue[]
  /** Disabled text fields of urlencoded / form-data bodies. */
  disabledBodyFields?: KeyValue[]
  scripts?: { prerequest?: string; test?: string; disabledPrerequest?: string; disabledTest?: string }
  savedResponses?: ParsedSavedResponse[]
  /** True when Postman SSL certificate verification is disabled for this request (directly or inherited). */
  tlsVerificationDisabled?: boolean
}

export interface ParsedFolder {
  name: string
  path: string[]
  requestCount: number
  requests: ParsedRequest[]
}

export interface ParsedScript {
  /** `collection` or the folder path joined with ` / `. */
  owner: string
  ownerPath: number[]
  listen: string
  source: string
  /** True when the event is switched off in Postman. It still ships in the export. */
  disabled?: boolean
}

/** Free-text documentation of the collection, a folder or a request. */
export interface ParsedDescription {
  kind: 'collection' | 'folder' | 'request'
  /** `collection`, the folder path joined with ` / `, or the request id. */
  owner: string
  /** Item path of the owner; `[]` for the collection. */
  ownerPath: number[]
  /** Set for request descriptions. */
  requestId?: string
  /** Truncated to 64 KB. */
  text: string
}

/** A variable defined on a folder or a request (not on the collection). */
export interface ParsedScopedVariable extends ParsedVariable {
  scope: 'folder' | 'request'
  /** The folder path joined with ` / ` or the request id. */
  owner: string
  ownerPath: number[]
  requestId?: string
}

/** A collection or folder that defines its own auth (requests may inherit it). */
export interface ParsedAuthOwner {
  /** `collection` or the folder path joined with ` / `. */
  owner: string
  ownerPath: number[]
  type: string
  fields: AuthEntry[]
}

export interface ParsedVariable {
  key: string
  value: string
  type?: string
  disabled?: boolean
}

export interface ParsedCollection {
  name: string
  version: string
  totalRequests: number
  totalFolders: number
  methods: Record<string, number>
  authTypes: Record<string, number>
  variables: string[]
  definedVariables: string[]
  requests: ParsedRequest[]
  folders: ParsedFolder[]
  collectionVariables?: ParsedVariable[]
  /** Postman environment and globals exports loaded with the collection (see `environment.ts`). */
  environments?: ParsedEnvironment[]
  /** Index into `environments` of the selected environment; globals are always applied. */
  activeEnvironment?: number
  /** Folder and request level variables. */
  scopedVariables?: ParsedScopedVariable[]
  /** Collection, folder and request descriptions. */
  descriptions?: ParsedDescription[]
  collectionAuthType?: string
  /** Collection- and folder-level auth definitions. */
  authOwners?: ParsedAuthOwner[]
  /** Collection- and folder-level scripts (request scripts live on each request). */
  scripts?: ParsedScript[]
  /** Non-fatal problems found while reading a malformed export. */
  parseWarnings?: string[]
  /** Identity platforms, endpoints and OAuth clients of the collection. Set by the audit, and only when identity signals exist. */
  identity?: IdentityProfile
}

/** Nesting deeper than this is almost certainly malformed and is skipped to protect the call stack. */
const MAX_DEPTH = 100
/** Items read from one collection. Beyond this the rest is skipped and a warning says so. */
const MAX_ITEMS = 100_000
const MAX_WARNINGS = 25
const MAX_RESPONSE_BODY_SCAN = 64_000
const MAX_SAVED_RESPONSES_PER_REQUEST = 50

type UnknownRecord = Record<string, unknown>

function isRecord(value: unknown): value is UnknownRecord {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function asText(value: unknown): string {
  if (value === undefined || value === null) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return ''
}

/** Postman descriptions may be a string or `{ content, type }`. */
function descriptionText(value: unknown): string {
  if (typeof value === 'string') return value
  if (isRecord(value)) return asText(value.content)
  return ''
}

function pathSegments(path: unknown): string[] {
  if (typeof path === 'string') return path.split('/').filter(Boolean)
  if (!Array.isArray(path)) return []
  return path.map((segment) => (isRecord(segment) ? asText(segment.value) : asText(segment)))
}

function getUrlString(url: unknown): string {
  if (!url) return ''
  if (typeof url === 'string') return url
  if (!isRecord(url)) return ''
  const raw = asText(url.raw)
  if (raw) return raw
  const host = Array.isArray(url.host) ? url.host.map(asText).join('.') : asText(url.host)
  const path = pathSegments(url.path).join('/')
  return `${host}/${path}`
}

function parseQueryFromRaw(rawUrl: string): KeyValue[] {
  const queryStart = rawUrl.indexOf('?')
  if (queryStart === -1) return []
  const query = rawUrl.slice(queryStart + 1).split('#')[0]
  return query
    .split('&')
    .filter(Boolean)
    .map((pair) => {
      const eq = pair.indexOf('=')
      const key = eq === -1 ? pair : pair.slice(0, eq)
      const value = eq === -1 ? '' : pair.slice(eq + 1)
      return { key: safeDecode(key), value: safeDecode(value) }
    })
}

function getPathVariables(url: unknown): KeyValue[] {
  if (!isRecord(url) || !Array.isArray(url.variable)) return []
  return url.variable
    .filter(isRecord)
    .map((entry) => ({ key: asText(entry.key), value: asText(entry.value) }))
    .filter((entry) => entry.key)
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value.replace(/\+/g, ' '))
  } catch {
    return value
  }
}

function getQueryParams(url: unknown, urlString: string): { active: KeyValue[]; disabled: KeyValue[] } {
  if (isRecord(url) && Array.isArray(url.query)) {
    const entries = url.query
      .filter((entry): entry is UnknownRecord => isRecord(entry))
      .map((entry) => ({ key: asText(entry.key), value: asText(entry.value), disabled: entry.disabled === true }))
      .filter((entry) => entry.key)
    return {
      active: entries.filter((entry) => !entry.disabled).map(({ key, value }) => ({ key, value })),
      disabled: entries.filter((entry) => entry.disabled).map(({ key, value }) => ({ key, value })),
    }
  }
  return { active: parseQueryFromRaw(urlString), disabled: [] }
}

interface NormalizedHeader {
  key: string
  value: string
  disabled?: boolean
}

/** Headers may be an array of `{ key, value }` or a raw `Key: value` string block. */
function normalizeHeaders(headers: unknown): NormalizedHeader[] {
  if (typeof headers === 'string') {
    return headers
      .split(/\r?\n/)
      .map((line) => {
        const colon = line.indexOf(':')
        if (colon <= 0) return null
        return { key: line.slice(0, colon).trim(), value: line.slice(colon + 1).trim() }
      })
      .filter((header): header is NormalizedHeader => !!header && !!header.key)
  }
  if (!Array.isArray(headers)) return []
  return headers
    .filter(isRecord)
    .map((header) => ({ key: asText(header.key), value: asText(header.value), disabled: header.disabled === true }))
    .filter((header) => header.key)
}

function formFields(entries: unknown, disabled = false): KeyValue[] {
  if (!Array.isArray(entries)) return []
  return entries
    .filter((entry): entry is UnknownRecord => isRecord(entry) && (entry.disabled === true) === disabled && entry.type !== 'file')
    .map((entry) => ({ key: asText(entry.key), value: asText(entry.value) }))
    .filter((entry) => entry.key)
}

interface BodyInfo {
  mode?: string
  raw?: string
  fields?: KeyValue[]
  disabledFields?: KeyValue[]
  graphqlQuery?: string
}

function readBody(body: unknown): BodyInfo {
  if (!isRecord(body)) return {}
  const mode = typeof body.mode === 'string' ? body.mode : undefined
  const graphql = isRecord(body.graphql) ? body.graphql : undefined
  const graphqlQuery = graphql ? asText(graphql.query) || undefined : undefined
  const urlencoded = formFields(body.urlencoded)
  const formdata = formFields(body.formdata)
  const disabledUrlencoded = formFields(body.urlencoded, true)
  const disabledFormdata = formFields(body.formdata, true)
  const pairs = (fields: KeyValue[]) => fields.map((entry) => `${entry.key}=${entry.value}`).join('&')

  if (mode === 'urlencoded') return { mode, fields: urlencoded, disabledFields: disabledUrlencoded, raw: pairs(urlencoded) || undefined }
  if (mode === 'formdata') return { mode, fields: formdata, disabledFields: disabledFormdata, raw: pairs(formdata) || undefined }
  if (mode === 'graphql') {
    const variables = graphql ? asText(graphql.variables) : ''
    return { mode, graphqlQuery, raw: graphqlQuery ? [graphqlQuery, variables].filter(Boolean).join('\n') : undefined }
  }
  if (mode === 'file') return { mode }
  if (mode === 'raw') return { mode, raw: asText(body.raw) || undefined }

  // Unknown or missing mode: keep the historical behavior (raw first, then urlencoded).
  const raw = typeof body.raw === 'string' ? body.raw : urlencoded.length ? pairs(urlencoded) : undefined
  return {
    mode,
    raw: raw || undefined,
    fields: urlencoded.length ? urlencoded : undefined,
    disabledFields: disabledUrlencoded.length ? disabledUrlencoded : undefined,
    graphqlQuery,
  }
}

function scriptSource(script: unknown): string {
  if (!isRecord(script)) return ''
  const exec = script.exec
  if (Array.isArray(exec)) return exec.map(asText).join('\n')
  return asText(exec)
}

function readEvents(events: unknown): Array<{ listen: string; source: string; disabled: boolean }> {
  if (!Array.isArray(events)) return []
  return events
    .filter((event): event is UnknownRecord => isRecord(event))
    .map((event) => ({ listen: asText(event.listen) || 'script', source: scriptSource(event.script), disabled: event.disabled === true }))
    .filter((event) => event.source.trim())
}

/** Saved request body as scannable text: raw text, or form fields as `key=value` pairs. */
function savedRequestBody(body: unknown): string | undefined {
  const info = readBody(body)
  const text = info.raw ?? (info.fields ?? []).map((entry) => `${entry.key}=${entry.value}`).join('&')
  return text ? text.slice(0, MAX_RESPONSE_BODY_SCAN) : undefined
}

function readSavedCookies(cookies: unknown): ParsedSavedResponse['cookies'] {
  if (!Array.isArray(cookies)) return undefined
  const list = cookies
    .filter(isRecord)
    .slice(0, 50)
    .map((cookie) => ({
      name: asText(cookie.name),
      secure: typeof cookie.secure === 'boolean' ? cookie.secure : undefined,
      httpOnly: typeof cookie.httpOnly === 'boolean' ? cookie.httpOnly : undefined,
      sameSite: asText(cookie.sameSite) || undefined,
    }))
    .filter((cookie) => cookie.name)
  return list.length ? list : undefined
}

function readSavedResponses(responses: unknown): ParsedSavedResponse[] {
  if (!Array.isArray(responses)) return []
  return responses
    .slice(0, MAX_SAVED_RESPONSES_PER_REQUEST)
    .filter(isRecord)
    .map((response) => {
      const original = isRecord(response.originalRequest) ? response.originalRequest : undefined
      const originalAuth = original && isRecord(original.auth) ? (original.auth as PostmanAuth) : undefined
      const body = asText(response.body)
      const originalHeaders = original ? normalizeHeaders(original.header) : []
      const disabledRequestHeaders = originalHeaders.filter((header) => header.disabled).map(({ key, value }) => ({ key, value }))
      return {
        name: asText(response.name) || 'Example',
        ...(typeof response.code === 'number' && Number.isFinite(response.code) ? { code: response.code } : {}),
        headers: normalizeHeaders(response.header).map(({ key, value }) => ({ key, value })),
        body: body ? body.slice(0, MAX_RESPONSE_BODY_SCAN) : undefined,
        requestHeaders: originalHeaders.filter((header) => !header.disabled).map(({ key, value }) => ({ key, value })),
        disabledRequestHeaders: disabledRequestHeaders.length ? disabledRequestHeaders : undefined,
        requestUrl: original ? getUrlString(original.url) || undefined : undefined,
        requestQuery: original ? getQueryParams(original.url, getUrlString(original.url)).active : undefined,
        requestBody: original ? savedRequestBody(original.body) : undefined,
        requestAuthType: originalAuth && !isInheritedAuth(originalAuth) ? normalizeAuthType(originalAuth.type) : undefined,
        requestAuthFields: originalAuth && !isInheritedAuth(originalAuth) ? getAuthEntries(originalAuth) : undefined,
        cookies: readSavedCookies(response.cookie),
      }
    })
}

function getBasicAuthCreds(auth: PostmanAuth | undefined): { username: string; password: string } | undefined {
  const entries = getAuthEntries(auth, 'basic')
  if (!entries.length) return undefined
  const username = entries.find((e) => e.key === 'username')?.value ?? ''
  const password = entries.find((e) => e.key === 'password')?.value ?? ''
  if (!username && !password) return undefined
  return { username, password }
}

function strictSslSetting(behavior: unknown): boolean | undefined {
  if (!isRecord(behavior)) return undefined
  return typeof behavior.strictSSL === 'boolean' ? behavior.strictSSL : undefined
}

interface InheritedContext {
  auth?: PostmanAuth
  authSource: AuthSource
  authOwnerPath?: number[]
  strictSSL?: boolean
}

interface ParseAccumulator {
  requests: ParsedRequest[]
  methods: Map<string, number>
  authTypes: Map<string, number>
  variables: Set<string>
  idCounts: Map<string, number>
  scripts: ParsedScript[]
  authOwners: ParsedAuthOwner[]
  scopedVariables: ParsedScopedVariable[]
  descriptions: ParsedDescription[]
  warnings: string[]
  /** Items visited so far (folders and requests), for the structural limit. */
  itemCount: number
}

function readScopedVariables(
  variables: unknown,
  scope: ParsedScopedVariable['scope'],
  owner: string,
  ownerPath: number[],
  requestId?: string
): ParsedScopedVariable[] {
  return readCollectionVariables(variables).map((variable) => ({ ...variable, scope, owner, ownerPath, requestId }))
}

function addDescription(
  acc: ParseAccumulator,
  kind: ParsedDescription['kind'],
  owner: string,
  ownerPath: number[],
  value: unknown,
  requestId?: string
): void {
  const text = descriptionText(value)
  if (!text.trim()) return
  const duplicate = acc.descriptions.some(
    (entry) => entry.owner === owner && entry.kind === kind && entry.text === text.slice(0, MAX_DESCRIPTION_LENGTH)
  )
  if (duplicate) return
  acc.descriptions.push({ kind, owner, ownerPath, requestId, text: text.slice(0, MAX_DESCRIPTION_LENGTH) })
}

function warn(acc: ParseAccumulator, message: string): void {
  if (acc.warnings.length < MAX_WARNINGS) acc.warnings.push(message)
}

function parseItem(rawItem: unknown, folderPath: string[], itemPath: number[], inherited: InheritedContext, acc: ParseAccumulator): void {
  if (!isRecord(rawItem)) {
    warn(acc, `Skipped a malformed item at position ${itemPath.join('.')}.`)
    return
  }
  if (itemPath.length > MAX_DEPTH) {
    warn(acc, `Skipped items nested deeper than ${MAX_DEPTH} levels.`)
    return
  }
  acc.itemCount += 1
  if (acc.itemCount > MAX_ITEMS) {
    if (acc.itemCount === MAX_ITEMS + 1)
      warn(acc, `Unsupported size: only the first ${MAX_ITEMS} items were read; the rest of the collection was skipped.`)
    return
  }

  const name = asText(rawItem.name) || (rawItem.request ? 'Untitled request' : 'Untitled folder')
  const strictSSL = strictSslSetting(rawItem.protocolProfileBehavior) ?? inherited.strictSSL

  if (isRecord(rawItem.request) || typeof rawItem.request === 'string') {
    // A bare string request is the URL (Postman shorthand).
    const req: UnknownRecord = typeof rawItem.request === 'string' ? { url: rawItem.request } : rawItem.request
    const method = (asText(req.method) || 'GET').toUpperCase()
    const url = getUrlString(req.url)
    const allHeaders = normalizeHeaders(req.header)
    const headers = allHeaders.filter((h) => !h.disabled).map((h) => ({ key: h.key, value: h.value }))
    const disabledHeaders = allHeaders.filter((h) => h.disabled).map((h) => ({ key: h.key, value: h.value }))
    const body = readBody(req.body)
    const bodyRaw = body.raw

    const ownAuth = isRecord(req.auth) ? (req.auth as PostmanAuth) : undefined
    const usesOwnAuth = !!ownAuth && !isInheritedAuth(ownAuth)
    const effectiveAuth = usesOwnAuth ? ownAuth : inherited.auth
    const authSource: AuthSource = usesOwnAuth ? 'request' : effectiveAuth ? inherited.authSource : 'none'
    const auth = normalizeAuthType(effectiveAuth?.type)
    const basicAuth = auth === 'basic' ? getBasicAuthCreds(effectiveAuth) : undefined
    const authFields = effectiveAuth && auth !== 'basic' && auth !== 'noauth' ? getAuthEntries(effectiveAuth) : undefined

    const protocol = detectRequestProtocol({
      method,
      url,
      headers: allHeaders,
      bodyMode: body.mode,
      bodyRaw: bodyRaw || body.graphqlQuery,
      graphqlQuery: body.graphqlQuery,
    })

    const queryParams = getQueryParams(req.url, url)
    const pathVariables = getPathVariables(req.url)
    const events = readEvents(rawItem.event)
    const joinSources = (listen: string, disabled: boolean) =>
      events
        .filter((e) => e.listen === listen && e.disabled === disabled)
        .map((e) => e.source)
        .join('\n') || undefined
    const scripts = events.length
      ? {
          prerequest: joinSources('prerequest', false),
          test: joinSources('test', false),
          disabledPrerequest: joinSources('prerequest', true),
          disabledTest: joinSources('test', true),
        }
      : undefined

    const allText = [
      url,
      headers.map((h) => h.key + h.value).join(''),
      bodyRaw || body.graphqlQuery || '',
      (authFields ?? []).map((field) => field.value).join(' '),
      basicAuth ? `${basicAuth.username} ${basicAuth.password}` : '',
    ].join(' ')
    extractVariableNames(allText).forEach((v) => acc.variables.add(v))

    // Both keys come from the file, so they are counted in maps and never read as object properties.
    acc.methods.set(method, (acc.methods.get(method) ?? 0) + 1)
    acc.authTypes.set(auth, (acc.authTypes.get(auth) ?? 0) + 1)

    const baseId = `${folderPath.join('/')}/${name}`.replace(/^\//, '') || name
    const seen = (acc.idCounts.get(baseId) ?? 0) + 1
    acc.idCounts.set(baseId, seen)
    const id = seen > 1 ? `${baseId}#${seen}` : baseId

    const savedResponses = readSavedResponses(rawItem.response)

    acc.requests.push({
      id,
      name,
      method,
      protocol,
      url,
      itemPath,
      pointer: itemPointer(itemPath),
      folderPath,
      auth,
      basicAuth,
      headers,
      disabledHeaders: disabledHeaders.length ? disabledHeaders : undefined,
      bodyRaw: bodyRaw || undefined,
      hasDescription: !!(descriptionText(req.description).trim() || descriptionText(rawItem.description).trim()),
      authSource,
      authOwnerPath: usesOwnAuth ? itemPath : effectiveAuth ? inherited.authOwnerPath : undefined,
      authFields: authFields?.length ? authFields : undefined,
      queryParams: queryParams.active.length ? queryParams.active : undefined,
      disabledQueryParams: queryParams.disabled.length ? queryParams.disabled : undefined,
      bodyMode: body.mode,
      bodyFields: body.fields?.length ? body.fields : undefined,
      disabledBodyFields: body.disabledFields?.length ? body.disabledFields : undefined,
      scripts,
      savedResponses: savedResponses.length ? savedResponses : undefined,
      tlsVerificationDisabled: strictSSL === false ? true : undefined,
      pathVariables: pathVariables.length ? pathVariables : undefined,
    })

    addDescription(acc, 'request', id, itemPath, req.description, id)
    addDescription(acc, 'request', id, itemPath, rawItem.description, id)
    acc.scopedVariables.push(...readScopedVariables(rawItem.variable, 'request', id, itemPath, id))
  }

  if (rawItem.item !== undefined && rawItem.item !== null) {
    if (!Array.isArray(rawItem.item)) {
      warn(acc, `Folder "${name}" has a non-array item list and was skipped.`)
      return
    }
    const newPath = [...folderPath, name]
    const folderAuth = isRecord(rawItem.auth) ? (rawItem.auth as PostmanAuth) : undefined
    const hasFolderAuth = !!folderAuth && !isInheritedAuth(folderAuth)
    const childContext: InheritedContext = hasFolderAuth
      ? { auth: folderAuth, authSource: 'folder', authOwnerPath: itemPath, strictSSL }
      : { ...inherited, strictSSL }
    if (hasFolderAuth) {
      acc.authOwners.push({
        owner: newPath.join(' / '),
        ownerPath: itemPath,
        type: normalizeAuthType(folderAuth?.type),
        fields: getAuthEntries(folderAuth),
      })
    }

    addDescription(acc, 'folder', newPath.join(' / '), itemPath, rawItem.description)
    acc.scopedVariables.push(...readScopedVariables(rawItem.variable, 'folder', newPath.join(' / '), itemPath))

    for (const event of readEvents(rawItem.event)) {
      acc.scripts.push({
        owner: newPath.join(' / '),
        ownerPath: itemPath,
        listen: event.listen,
        source: event.source,
        disabled: event.disabled || undefined,
      })
    }

    rawItem.item.forEach((child, index) => parseItem(child, newPath, [...itemPath, index], childContext, acc))
  }
}

function readCollectionVariables(variables: unknown): ParsedVariable[] {
  if (!Array.isArray(variables)) return []
  return variables
    .filter(isRecord)
    .map((variable) => ({
      key: asText(variable.key),
      value: asText(variable.value),
      type: typeof variable.type === 'string' ? variable.type : undefined,
      disabled: variable.disabled === true ? true : undefined,
    }))
    .filter((variable) => variable.key)
}

export function parseCollection(json: unknown): ParsedCollection {
  if (!isRecord(json) || !Array.isArray(json.item)) throw new Error('Invalid Postman collection format')
  const col = json as unknown as PostmanCollection & UnknownRecord

  const acc: ParseAccumulator = {
    requests: [],
    methods: new Map<string, number>(),
    authTypes: new Map<string, number>(),
    variables: new Set<string>(),
    idCounts: new Map<string, number>(),
    scripts: [],
    authOwners: [],
    scopedVariables: [],
    descriptions: [],
    warnings: [],
    itemCount: 0,
  }

  const collectionAuth = isRecord(col.auth) && !isInheritedAuth(col.auth) ? (col.auth as PostmanAuth) : undefined
  const rootContext: InheritedContext = {
    auth: collectionAuth,
    authSource: collectionAuth ? 'collection' : 'none',
    authOwnerPath: collectionAuth ? [] : undefined,
    strictSSL: strictSslSetting(col.protocolProfileBehavior),
  }

  if (collectionAuth) {
    acc.authOwners.push({
      owner: 'collection',
      ownerPath: [],
      type: normalizeAuthType(collectionAuth.type),
      fields: getAuthEntries(collectionAuth),
    })
  }

  addDescription(acc, 'collection', 'collection', [], isRecord(col.info) ? col.info.description : undefined)

  for (const event of readEvents(col.event)) {
    acc.scripts.push({
      owner: 'collection',
      ownerPath: [],
      listen: event.listen,
      source: event.source,
      disabled: event.disabled || undefined,
    })
  }

  col.item.forEach((item, index) => parseItem(item, [], [index], rootContext, acc))

  const collectionVariables = readCollectionVariables(col.variable)
  const definedVariables = collectionVariables.map((v) => v.key)
  const allVars = [...acc.variables, ...definedVariables]
  const variables = [...new Set(allVars)]

  const folderMap = new Map<string, ParsedFolder>()
  acc.requests.forEach((r) => {
    const pathKey = r.folderPath.join('/')
    const folder = folderMap.get(pathKey) || {
      name: r.folderPath[r.folderPath.length - 1] || 'Root',
      path: r.folderPath,
      requestCount: 0,
      requests: [],
    }
    folder.requestCount++
    folder.requests.push(r)
    folderMap.set(pathKey, folder)
  })

  const rootRequests = acc.requests.filter((r) => r.folderPath.length === 0)
  if (rootRequests.length > 0 && !folderMap.has('')) {
    folderMap.set('', {
      name: 'Root',
      path: [],
      requestCount: rootRequests.length,
      requests: rootRequests,
    })
  }

  const folders = Array.from(folderMap.values()).filter((f) => f.requests.length > 0)

  const info: UnknownRecord = isRecord(col.info) ? col.info : {}
  const schema = asText(info.schema)
  const version = schema.includes('2.1') ? '2.1' : schema.includes('2.0') ? '2.0' : '2.1'

  return {
    name: asText(info.name) || 'Untitled',
    version,
    totalRequests: acc.requests.length,
    totalFolders: folders.length,
    methods: Object.fromEntries(acc.methods),
    authTypes: Object.fromEntries(acc.authTypes),
    variables,
    definedVariables,
    requests: acc.requests,
    folders,
    collectionVariables,
    scopedVariables: acc.scopedVariables,
    descriptions: acc.descriptions,
    collectionAuthType: collectionAuth ? normalizeAuthType(collectionAuth.type) : undefined,
    authOwners: acc.authOwners,
    scripts: acc.scripts,
    parseWarnings: acc.warnings,
  }
}
