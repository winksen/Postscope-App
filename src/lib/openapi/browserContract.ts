import type { ParsedCollection } from '../parser'
import { compareAuthDrift, type AuthDriftResult, type AuthRequest } from './authDrift'
import { checkSpecificationExamples, type ContractReport } from './contract'
import { matchOperations, type MatchRequest, type MatchResult } from './match'
import { normalizeOpenApi } from './normalize'
import { parseOpenApiText } from './parse'

/**
 * Compares a loaded collection, in any format, with an OpenAPI 3.x description, in the browser. The result is shown and
 * discarded: it is not a finding, it does not change the score, baselines or fingerprints, and nothing is stored or sent.
 * The collection is only read.
 *
 * References are not resolved in the browser. A `$ref` to another file is listed in `diagnostics`, and a `$ref` to a
 * network address is refused by the parser.
 */
export type ContractComparison =
  { ok: true; match: MatchResult; drift: AuthDriftResult; examples: ContractReport; diagnostics: string[] } | { ok: false; message: string }

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/** Most references listed one by one; the rest are counted. */
const MAX_LISTED_REFS = 20

/** Every distinct `$ref` that points outside the document (a relative file path), in document order. */
function fileReferences(root: unknown): string[] {
  const found: string[] = []
  const seen = new Set<object>()
  const stack: unknown[] = [root]
  while (stack.length) {
    const node = stack.pop()
    if (typeof node !== 'object' || node === null || seen.has(node)) continue
    seen.add(node)
    if (isRecord(node) && typeof node.$ref === 'string' && !node.$ref.trim().startsWith('#') && !found.includes(node.$ref))
      found.push(node.$ref)
    const children = Array.isArray(node) ? node : Object.values(node)
    for (let index = children.length - 1; index >= 0; index -= 1) stack.push(children[index])
  }
  return found
}

function fileReferenceDiagnostics(document: Record<string, unknown>): string[] {
  const references = fileReferences(document)
  const lines = references
    .slice(0, MAX_LISTED_REFS)
    .map(
      (ref) =>
        `The reference "${ref.slice(0, 120)}" points to another file and was not resolved. Bundle the document into one file to include it.`
    )
  if (references.length > MAX_LISTED_REFS)
    lines.push(`${references.length - MAX_LISTED_REFS} more reference(s) to other files were not resolved.`)
  return lines
}

export function compareWithContract(text: string, parsed: ParsedCollection, bindings: Record<string, string>): ContractComparison {
  const read = parseOpenApiText(text)
  if (!read.ok) return { ok: false, message: read.problem }
  const api = normalizeOpenApi(read.version, read.document)
  const matchRequests: MatchRequest[] = parsed.requests.map((request) => ({ id: request.id, method: request.method, url: request.url }))
  const authRequests: AuthRequest[] = parsed.requests.map((request) => ({
    id: request.id,
    auth: request.auth,
    ...(request.authFields ? { authFields: request.authFields } : {}),
    headers: request.headers,
    url: request.url,
  }))
  const cleanBindings: Record<string, string> = {}
  for (const [name, value] of Object.entries(bindings)) if (value.trim()) cleanBindings[name] = value.trim()
  const match = matchOperations(api, matchRequests, { bindings: cleanBindings })
  const drift = compareAuthDrift(api, match, authRequests)
  const examples = checkSpecificationExamples(read.document)
  return { ok: true, match, drift, examples, diagnostics: [...api.diagnostics, ...fileReferenceDiagnostics(read.document)] }
}
