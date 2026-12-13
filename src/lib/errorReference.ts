/** Failures an operator has to look up carry the reference that finds them in the server log. */
export function withReference(message: string, status: number, requestId: unknown): string {
  return (status >= 500 || status === 413) && typeof requestId === 'string' && requestId ? `${message} (reference ${requestId})` : message
}
