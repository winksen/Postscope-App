import fs from 'node:fs'
import path from 'node:path'
import { isRemoteRef, parseStructuredText } from '../src/lib/openapi/parse'

/**
 * Resolves `$ref` in a local OpenAPI file under an approved input root. Nothing is fetched: a reference with a scheme or a
 * protocol relative address is a diagnostic. Every file is read through its real path, which must stay inside the real root
 * (so `..` and symlinks cannot leave it), and every reference that cannot be resolved stays in the result as `{ $ref }`
 * with a diagnostic, so a missing file is never a silent omission.
 */
export const REF_LIMITS = { depth: 24, files: 64, bytes: 8_000_000, refs: 20_000 } as const

export type RefCode = 'network' | 'outside-root' | 'missing' | 'cycle' | 'depth' | 'limit' | 'invalid' | 'pointer'
export interface RefDiagnostic {
  code: RefCode
  /** Where the reference is, as `file#/pointer`. */
  at: string
  ref: string
  message: string
}

export interface ResolveResult {
  document: unknown
  diagnostics: RefDiagnostic[]
  /** Root relative paths of the files that were read, entry first. */
  files: string[]
  /** True only when every reference was resolved. */
  complete: boolean
}

type Doc = { rel: string; real: string; value: unknown }

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const within = (root: string, target: string) => target === root || target.startsWith(root.endsWith(path.sep) ? root : root + path.sep)
const decodePointer = (text: string) => text.replace(/~1/g, '/').replace(/~0/g, '~')

function pointer(value: unknown, fragment: string): { found: true; value: unknown } | { found: false } {
  if (fragment === '' || fragment === '#') return { found: true, value }
  if (!fragment.startsWith('#/')) return { found: false }
  let current = value
  for (const raw of fragment.slice(2).split('/')) {
    let key: string
    try {
      key = decodePointer(decodeURIComponent(raw))
    } catch {
      return { found: false }
    }
    if (Array.isArray(current) && /^\d+$/.test(key) && Number(key) < current.length) current = current[Number(key)]
    else if (isRecord(current) && Object.prototype.hasOwnProperty.call(current, key)) current = current[key]
    else return { found: false }
  }
  return { found: true, value: current }
}

export function resolveOpenApiRefs(entryFile: string, root: string): ResolveResult {
  const diagnostics: RefDiagnostic[] = []
  const files: string[] = []
  const docs = new Map<string, Doc | { error: RefDiagnostic['code']; message: string }>()
  let bytes = 0
  let refs = 0
  const realRoot = fs.realpathSync(root)

  const load = (file: string): Doc | { error: RefDiagnostic['code']; message: string } => {
    let real: string
    try {
      real = fs.realpathSync(file)
    } catch {
      return { error: 'missing', message: 'the file does not exist' }
    }
    if (!within(realRoot, real)) return { error: 'outside-root', message: 'the file is outside the approved input root' }
    const known = docs.get(real)
    if (known) return known
    let result: Doc | { error: RefDiagnostic['code']; message: string }
    const stat = fs.statSync(real)
    if (!stat.isFile()) result = { error: 'missing', message: 'the path is not a file' }
    else if (files.length >= REF_LIMITS.files) result = { error: 'limit', message: `more than ${REF_LIMITS.files} files are referenced` }
    else if (bytes + stat.size > REF_LIMITS.bytes)
      result = { error: 'limit', message: `the referenced files exceed ${REF_LIMITS.bytes} bytes` }
    else {
      bytes += stat.size
      const parsed = parseStructuredText(fs.readFileSync(real, 'utf8'))
      const rel = path.relative(realRoot, real).split(path.sep).join('/')
      if (parsed.ok) {
        files.push(rel)
        result = { rel, real, value: parsed.value }
      } else result = { error: 'invalid', message: parsed.problem }
    }
    docs.set(real, result)
    return result
  }

  const diagnose = (code: RefDiagnostic['code'], at: string, ref: string, message: string) => {
    diagnostics.push({ code, at, ref: ref.slice(0, 120), message })
  }

  const resolveValue = (node: unknown, doc: Doc, trail: string, stack: string[], depth: number): unknown => {
    if (typeof node !== 'object' || node === null) return node
    if (Array.isArray(node)) return node.map((item, index) => resolveValue(item, doc, `${trail}/${index}`, stack, depth))
    const ref = (node as Record<string, unknown>).$ref
    if (typeof ref === 'string') return resolveRef(node as Record<string, unknown>, ref, doc, trail, stack, depth)
    const out: Record<string, unknown> = {}
    for (const [key, child] of Object.entries(node))
      out[key] = resolveValue(child, doc, `${trail}/${key.replace(/~/g, '~0').replace(/\//g, '~1')}`, stack, depth)
    return out
  }

  const resolveRef = (node: Record<string, unknown>, ref: string, doc: Doc, trail: string, stack: string[], depth: number): unknown => {
    const at = `${doc.rel}#${trail || '/'}`
    const keep = (code: RefDiagnostic['code'], message: string) => {
      diagnose(code, at, ref, message)
      return { ...node }
    }
    refs += 1
    if (refs > REF_LIMITS.refs) return keep('limit', `more than ${REF_LIMITS.refs} references`)
    if (isRemoteRef(ref)) return keep('network', 'references to network addresses are never fetched')
    if (depth >= REF_LIMITS.depth) return keep('depth', `references are nested more than ${REF_LIMITS.depth} levels deep`)
    const hash = ref.indexOf('#')
    const filePart = hash === -1 ? ref : ref.slice(0, hash)
    const fragment = hash === -1 ? '' : ref.slice(hash)
    let target: Doc
    if (filePart === '') target = doc
    else {
      let decoded: string
      try {
        decoded = decodeURIComponent(filePart)
      } catch {
        return keep('invalid', 'the reference is not valid text')
      }
      if (path.isAbsolute(decoded) || /^[a-z]:/i.test(decoded) || decoded.includes('\0'))
        return keep('outside-root', 'absolute paths are not allowed')
      const loaded = load(path.resolve(path.dirname(doc.real), decoded))
      if ('error' in loaded) return keep(loaded.error, loaded.message)
      target = loaded
    }
    const key = `${target.real}${fragment}`
    if (stack.includes(key)) return keep('cycle', 'the reference is part of a cycle and was left unresolved')
    const found = pointer(target.value, fragment)
    if (!found.found) return keep('pointer', `the pointer ${fragment || '#'} does not exist in ${target.rel}`)
    return resolveValue(found.value, target, fragment.slice(1), [...stack, key], depth + 1)
  }

  const entry = load(path.resolve(entryFile))
  if ('error' in entry) {
    diagnose(entry.error, entryFile, entryFile, entry.message)
    return { document: null, diagnostics, files, complete: false }
  }
  const document = resolveValue(entry.value, entry, '', [entry.real], 0)
  return { document, diagnostics, files, complete: diagnostics.length === 0 }
}
