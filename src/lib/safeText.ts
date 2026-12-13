/**
 * The text of a primitive value from an untrusted document, empty for anything else. `String(value)` throws on an object
 * whose `toString` is not a function, which a file can contain.
 */
export function safeText(value: unknown): string {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' ? String(value) : ''
}
