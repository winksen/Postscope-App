import { HTTP_METHODS } from './normalize'
import type { MatchResult } from './match'
import { validateAgainstSchema } from './schema'

/**
 * Contract checks that need no request to be sent: the examples in a specification against its own schemas, and a collection
 * request (content type, required parameters, JSON body) against its matched operation. Every issue carries the JSON pointer of
 * the specification location it comes from. Schema keywords the evaluator does not understand are disclosed per operation
 * (`unsupported`), so "no issue" is never read as "fully validated".
 */
export interface ContractIssue {
  kind: 'example-invalid' | 'content-type' | 'missing-parameter' | 'body-invalid' | 'body-not-json' | 'example-parameter-invalid'
  /** `METHOD /path`. */
  operation: string
  /** JSON pointer into the specification of the schema or example concerned. */
  pointer: string
  /** Request id when the issue is about a collection request. */
  requestId?: string
  message: string
}

export interface ContractReport {
  issues: ContractIssue[]
  /** Keywords that were not evaluated, by operation. */
  unsupported: Array<{ operation: string; keywords: string[] }>
  /** Operations whose schema evaluation hit its budget. */
  truncated: string[]
  /** Number of examples and bodies that were evaluated. */
  checked: number
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const escapePointer = (text: string) => text.replace(/~/g, '~0').replace(/\//g, '~1')
const isJsonType = (type: string) => /^application\/(?:[\w.+-]+\+)?json(?:\s*;.*)?$/i.test(type.trim())
const baseType = (type: string) => type.split(';')[0].trim().toLowerCase()

interface Located {
  operation: string
  pointer: string
  node: Record<string, unknown>
}

function operations(document: Record<string, unknown>): Located[] {
  const out: Located[] = []
  const paths = isRecord(document.paths) ? document.paths : {}
  for (const path of Object.keys(paths).sort()) {
    const item = paths[path]
    if (!isRecord(item)) continue
    for (const method of HTTP_METHODS) {
      const node = item[method]
      if (isRecord(node))
        out.push({ operation: `${method.toUpperCase()} ${path}`, pointer: `/paths/${escapePointer(path)}/${method}`, node })
    }
  }
  return out
}

function parameterList(document: Record<string, unknown>, located: Located): Array<{ pointer: string; node: Record<string, unknown> }> {
  const [, path] = located.operation.split(' ')
  const item = (document.paths as Record<string, unknown>)[path]
  const out: Array<{ pointer: string; node: Record<string, unknown> }> = []
  const base = `/paths/${escapePointer(path)}`
  const own = Array.isArray(located.node.parameters) ? located.node.parameters : []
  const shared = isRecord(item) && Array.isArray(item.parameters) ? item.parameters : []
  shared.forEach((node, index) => isRecord(node) && !('$ref' in node) && out.push({ pointer: `${base}/parameters/${index}`, node }))
  own.forEach((node, index) => isRecord(node) && !('$ref' in node) && out.push({ pointer: `${located.pointer}/parameters/${index}`, node }))
  return out
}

function mediaTypes(content: unknown): Array<[string, Record<string, unknown>]> {
  return isRecord(content) ? Object.entries(content).filter((entry): entry is [string, Record<string, unknown>] => isRecord(entry[1])) : []
}

/** The examples of a media type object, each with its pointer. */
function examplesOf(media: Record<string, unknown>, pointer: string): Array<{ pointer: string; value: unknown }> {
  const out: Array<{ pointer: string; value: unknown }> = []
  if ('example' in media) out.push({ pointer: `${pointer}/example`, value: media.example })
  if (isRecord(media.examples))
    for (const [name, item] of Object.entries(media.examples))
      if (isRecord(item) && 'value' in item) out.push({ pointer: `${pointer}/examples/${escapePointer(name)}/value`, value: item.value })
  return out
}

export function checkSpecificationExamples(document: Record<string, unknown>): ContractReport {
  const report: ContractReport = { issues: [], unsupported: [], truncated: [], checked: 0 }
  for (const located of operations(document)) {
    const keywords = new Set<string>()
    let truncated = false
    const run = (schema: unknown, value: unknown, pointer: string, kind: ContractIssue['kind'], what: string) => {
      const result = validateAgainstSchema(schema, value)
      report.checked += 1
      result.unsupported.forEach((keyword) => keywords.add(keyword))
      truncated ||= result.truncated
      for (const error of result.errors)
        report.issues.push({ kind, operation: located.operation, pointer, message: `${what}${error.path || ' (value)'}: ${error.message}` })
    }
    const body = isRecord(located.node.requestBody) ? located.node.requestBody : undefined
    for (const [type, media] of mediaTypes(body?.content)) {
      if (!('schema' in media)) continue
      const pointer = `${located.pointer}/requestBody/content/${escapePointer(type)}`
      for (const example of examplesOf(media, pointer))
        run(media.schema, example.value, example.pointer, 'example-invalid', 'request example')
    }
    if (isRecord(located.node.responses))
      for (const [status, response] of Object.entries(located.node.responses))
        if (isRecord(response))
          for (const [type, media] of mediaTypes(response.content)) {
            if (!('schema' in media)) continue
            const pointer = `${located.pointer}/responses/${escapePointer(status)}/content/${escapePointer(type)}`
            for (const example of examplesOf(media, pointer))
              run(media.schema, example.value, example.pointer, 'example-invalid', `response ${status} example`)
          }
    for (const parameter of parameterList(document, located)) {
      if (!isRecord(parameter.node.schema) || !('example' in parameter.node)) continue
      run(
        parameter.node.schema,
        parameter.node.example,
        `${parameter.pointer}/example`,
        'example-parameter-invalid',
        `parameter ${String(parameter.node.name)} example`
      )
    }
    if (keywords.size) report.unsupported.push({ operation: located.operation, keywords: [...keywords].sort() })
    if (truncated) report.truncated.push(located.operation)
  }
  return report
}

export interface ContractRequest {
  id: string
  headers?: ReadonlyArray<{ key: string; value?: string }>
  bodyRaw?: string
  url?: string
}

/** Checks matched collection requests against their operation. Requests that were not matched are not checked. */
export function checkRequestsAgainstSpecification(
  document: Record<string, unknown>,
  match: MatchResult,
  requests: readonly ContractRequest[]
): ContractReport {
  const report: ContractReport = { issues: [], unsupported: [], truncated: [], checked: 0 }
  const byId = new Map(requests.map((request) => [request.id, request]))
  const located = new Map(operations(document).map((entry) => [entry.operation, entry]))
  const keywordsByOperation = new Map<string, Set<string>>()
  for (const matched of match.matches) {
    const request = byId.get(matched.requestId)
    const entry = matched.operation ? located.get(matched.operation) : undefined
    if (!request || !entry || (matched.status !== 'exact' && matched.status !== 'probable')) continue
    const add = (kind: ContractIssue['kind'], pointer: string, message: string) =>
      report.issues.push({ kind, operation: entry.operation, pointer, requestId: request.id, message })
    const body = isRecord(entry.node.requestBody) ? entry.node.requestBody : undefined
    const media = mediaTypes(body?.content)
    const contentType = request.headers?.find((header) => header.key.toLowerCase() === 'content-type')?.value?.trim()
    const hasBody = typeof request.bodyRaw === 'string' && request.bodyRaw.trim() !== ''
    if (hasBody && media.length) {
      const declaredTypes = media.map(([type]) => baseType(type))
      if (
        contentType &&
        !/\{\{/.test(contentType) &&
        !declaredTypes.some(
          (type) =>
            type === baseType(contentType) || type === '*/*' || (type.endsWith('/*') && baseType(contentType).startsWith(type.slice(0, -1)))
        )
      )
        add(
          'content-type',
          `${entry.pointer}/requestBody/content`,
          `The request sends ${baseType(contentType)}; the operation accepts ${declaredTypes.join(', ')}.`
        )
      const chosen =
        media.find(([type]) => contentType && baseType(type) === baseType(contentType)) ?? media.find(([type]) => isJsonType(type))
      if (
        chosen &&
        isJsonType(chosen[0]) &&
        isRecord(chosen[1]) &&
        'schema' in chosen[1] &&
        (!contentType || isJsonType(contentType) || /\{\{/.test(contentType))
      ) {
        const pointer = `${entry.pointer}/requestBody/content/${escapePointer(chosen[0])}/schema`
        let parsed: unknown
        let ok = true
        try {
          parsed = JSON.parse(request.bodyRaw as string)
        } catch {
          ok = false
        }
        if (!ok) {
          // A body with `{{variables}}` outside strings is not JSON until it is filled in: not an error.
          if (!/\{\{/.test(request.bodyRaw as string))
            add('body-not-json', pointer, 'The body is not valid JSON, but the operation declares a JSON body.')
        } else {
          const result = validateAgainstSchema(chosen[1].schema, parsed)
          report.checked += 1
          if (result.unsupported.length)
            (keywordsByOperation.get(entry.operation) ?? keywordsByOperation.set(entry.operation, new Set()).get(entry.operation))?.add(
              result.unsupported.join('\u0000')
            )
          if (result.truncated) report.truncated.push(entry.operation)
          for (const error of result.errors) add('body-invalid', pointer, `Body${error.path || ' (value)'}: ${error.message}`)
        }
      }
    } else if (!hasBody && body?.required === true)
      add('body-invalid', `${entry.pointer}/requestBody`, 'The operation requires a request body and the request has none.')
    for (const parameter of parameterList(document, entry)) {
      if (parameter.node.required !== true && parameter.node.in !== 'path') continue
      const name = String(parameter.node.name)
      if (
        parameter.node.in === 'query' &&
        request.url !== undefined &&
        !new RegExp(`[?&]${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:=|&|#|$)`).test(request.url) &&
        !/\{\{[^}]*\}\}\s*$/.test(request.url.split('?')[1] ?? '')
      )
        add('missing-parameter', `${parameter.pointer}`, `The required query parameter ${name} is not in the URL.`)
      if (
        parameter.node.in === 'header' &&
        request.headers &&
        !request.headers.some((header) => header.key.toLowerCase() === name.toLowerCase())
      )
        add('missing-parameter', `${parameter.pointer}`, `The required header ${name} is not set.`)
    }
  }
  for (const [operation, keywords] of keywordsByOperation)
    report.unsupported.push({ operation, keywords: [...new Set([...keywords].flatMap((entry) => entry.split('\u0000')))].sort() })
  report.truncated = [...new Set(report.truncated)]
  return report
}
