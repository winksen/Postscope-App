import { redactSecretsInText } from './secretPatterns'

/**
 * Remediation notes and references. A note is short plain text: markup and script schemes are refused, and anything
 * shaped like a credential is replaced before it is stored. A reference is an HTTPS link to an issue tracker, stored
 * without credentials, query string or fragment.
 */
export const NOTE_KINDS = ['note', 'rationale', 'reference'] as const
export type NoteKind = (typeof NOTE_KINDS)[number]

export const MAX_NOTE_LENGTH = 1000
export const MAX_URL_LENGTH = 500

export class NoteError extends Error {}

const ACTIVE_CONTENT = /<\s*[a-z!/?]|&lt;\s*script|\b(?:javascript|vbscript|data)\s*:|\bon[a-z]{3,}\s*=|[‎‏‪-‮⁦-⁩]/i

export function sanitizeNote(input: unknown): { text: string; redacted: number } {
  if (typeof input !== 'string') throw new NoteError('The note must be text.')
  const text = input.replace(/\r\n?/g, '\n').trim()
  if (!text) throw new NoteError('The note is empty.')
  if (text.length > MAX_NOTE_LENGTH) throw new NoteError(`The note is longer than ${MAX_NOTE_LENGTH} characters.`)
  if ([...text].some((char) => char.charCodeAt(0) < 32 && char !== '\n' && char !== '\t'))
    throw new NoteError('The note contains control characters.')
  if (ACTIVE_CONTENT.test(text))
    throw new NoteError('Notes are plain text: markup, script links and hidden direction marks are not allowed.')
  let redacted = 0
  const clean = redactSecretsInText(text, () => {
    redacted += 1
    return '[redacted]'
  })
  return { text: clean, redacted }
}

export function sanitizeLabel(input: unknown): string | undefined {
  if (input === undefined || input === null || input === '') return undefined
  const { text } = sanitizeNote(input)
  if (text.length > 80 || text.includes('\n')) throw new NoteError('The label must be one line of up to 80 characters.')
  return text
}

/** Validates a tracker link. Returns the stored form and whether a query or fragment was dropped. */
export function parseReference(input: unknown): { url: string; stripped: boolean } {
  if (typeof input !== 'string' || !input.trim() || input.length > MAX_URL_LENGTH)
    throw new NoteError(`The link must be an https address of up to ${MAX_URL_LENGTH} characters.`)
  let url: URL
  try {
    url = new URL(input.trim())
  } catch {
    throw new NoteError('The link is not a valid address.')
  }
  if (url.protocol !== 'https:') throw new NoteError('Only https links are accepted.')
  if (url.username || url.password) throw new NoteError('The link must not contain a user name or password.')
  if (!url.hostname || !url.hostname.includes('.') || /^\d+\.\d+\.\d+\.\d+$/.test(url.hostname) || url.hostname.startsWith('['))
    throw new NoteError('The link must use a host name.')
  const stripped = url.search !== '' || url.hash !== ''
  url.search = ''
  url.hash = ''
  return { url: url.toString(), stripped }
}
