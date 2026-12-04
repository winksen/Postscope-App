import type { ParsedCollection, ParsedRequest } from './parser'
import type { FindingSink } from './iam/sink'

/**
 * Optional collection quality checks (V0.4.30). Everything here reads the export only. A missing example is reported
 * as missing from the export; it is never worded as proof that the service lacks the capability.
 */
const PAGINATION_PARAMS =
  /^(?:limit|page|page_?size|per_?page|page_?number|page_?token|next_?page_?token|cursor|after|before|offset|skip|take|top|max_?results|start_?index|count)$/i
const IDEMPOTENCY_HEADERS = /^(?:idempotency-key|x-idempotency-key|idempotent-key|x-request-id)$/i
const VERSION_HEADERS = /^(?:api-version|x-api-version|x-version|openai-version|stripe-version)$/i
const VERSION_PATH = /(?:^|\/)v\d+(?:[.-]\d+)*(?:\/|$)|(?:^|\/)\d{4}-\d{2}-\d{2}(?:\/|$)/i
const VERSION_VARIABLE = /^(?:api_?)?version$/i
/** Endpoints that are not resource collections or creations, so list and idempotency conventions do not apply. */
const NOT_RESOURCE =
  /\/(?:token|login|logout|oauth2?|auth|authorize|search|query|graphql|health|status|ping|me|whoami|userinfo|introspect|revoke|jwks|\.well-known|scim)(?:\/|$|\?)/i
const MIN_DESCRIPTION = 15

function pathOf(request: ParsedRequest): string {
  const url = request.url.split('?')[0].replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, '')
  return url.startsWith('/') ? url : `/${url}`
}

function queryKeys(request: ParsedRequest): string[] {
  const query = request.url.split('?')[1] ?? ''
  return query
    .split('&')
    .map((pair) => decodeURIComponent(pair.split('=')[0] ?? '').trim())
    .filter(Boolean)
}

function isCollectionPath(path: string): boolean {
  const last = path.split('/').filter(Boolean).pop() ?? ''
  if (!last || last.startsWith(':') || last.includes('{{') || last === '*') return false
  return /s$/i.test(last) && !/ss$/i.test(last)
}

export function checkApiQuality(parsed: ParsedCollection, out: FindingSink): void {
  const descriptions = new Map(
    (parsed.descriptions ?? [])
      .filter((entry) => entry.kind === 'request' && entry.requestId)
      .map((entry) => [entry.requestId as string, entry.text.trim()])
  )
  const documentsExamples = parsed.requests.some((request) => (request.savedResponses ?? []).length > 0)

  for (const request of parsed.requests) {
    const path = pathOf(request)
    const text = descriptions.get(request.id)
    if (
      text !== undefined &&
      text.length > 0 &&
      (text.length < MIN_DESCRIPTION || text.toLowerCase() === request.name.trim().toLowerCase())
    )
      out.add('QUALITY_THIN_DESCRIPTION', request.id, { location: 'description', preview: text.slice(0, 40) })

    if (documentsExamples && !(request.savedResponses ?? []).some((response) => (response.code ?? 0) >= 400))
      out.add('QUALITY_NO_ERROR_EXAMPLE', request.id, { location: 'saved responses', preview: 'no 4xx or 5xx example' })

    if (
      request.method.toUpperCase() === 'GET' &&
      isCollectionPath(path) &&
      !NOT_RESOURCE.test(`${path}/`) &&
      !queryKeys(request).some((key) => PAGINATION_PARAMS.test(key))
    )
      out.add('QUALITY_NO_PAGINATION_EXAMPLE', request.id, { location: path, preview: 'no pagination parameter in the example' })

    if (
      request.method.toUpperCase() === 'POST' &&
      !NOT_RESOURCE.test(`${path}/`) &&
      !request.headers.some((header) => IDEMPOTENCY_HEADERS.test(header.key.trim()))
    )
      out.add('QUALITY_NO_IDEMPOTENCY_EXAMPLE', request.id, { location: path, preview: 'no idempotency header in the example' })
  }

  if (parsed.requests.length > 0) {
    const showsVersion =
      parsed.requests.some(
        (request) =>
          VERSION_PATH.test(pathOf(request)) ||
          request.headers.some((header) => VERSION_HEADERS.test(header.key.trim())) ||
          queryKeys(request).some((key) => VERSION_HEADERS.test(key) || VERSION_VARIABLE.test(key))
      ) || (parsed.collectionVariables ?? []).some((variable) => VERSION_VARIABLE.test(variable.key.trim()) || /v\d+/i.test(variable.value))
    if (!showsVersion)
      out.add('QUALITY_NO_VERSION_METADATA', undefined, { location: 'collection', preview: 'no version in paths, headers or variables' })
  }
}
