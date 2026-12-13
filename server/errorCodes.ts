/** Stable codes for failed API requests. Clients may branch on them; messages may be reworded. */
const CODES: Record<number, string> = {
  400: 'invalid_request',
  401: 'unauthenticated',
  403: 'forbidden',
  404: 'not_found',
  405: 'method_not_allowed',
  // Not `conflict`: that code means a versioned edit lost a race and carries the current value.
  409: 'state_conflict',
  413: 'too_large',
  415: 'unsupported_type',
  422: 'unprocessable',
  429: 'rate_limited',
  503: 'unavailable',
  507: 'storage_full',
}

export const errorCodeFor = (status: number): string => CODES[status] ?? (status >= 500 ? 'internal' : 'invalid_request')

/**
 * Adds `code` to an error body that has a message, and `requestId` to server and size failures. Refusals stay byte for
 * byte alike, so they cannot be told apart; their reference is the `X-Request-Id` header. A code the handler chose is kept.
 */
export function withErrorDetails(status: number, body: unknown, requestId: unknown): unknown {
  if (status < 400 || !body || typeof body !== 'object' || typeof (body as { error?: unknown }).error !== 'string') return body
  return {
    code: errorCodeFor(status),
    ...((status >= 500 || status === 413) && typeof requestId === 'string' ? { requestId } : {}),
    ...(body as Record<string, unknown>),
  }
}
