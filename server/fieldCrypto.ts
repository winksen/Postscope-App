import { decryptRecord, encryptRecord, isEnvelope, type Envelope } from './libraryCrypto'
import type { MetadataStore } from './metadataStore'
import { getLibraryEncryption } from './runtimeConfig'

/**
 * Encryption of the sensitive free text kept in the metadata database, with the library keys. A stored value is either
 * the text itself (no key configured, or written before one was) or `enc:v1:<envelope>`. The column and row id are bound
 * into the envelope, so a value copied to another row or column does not decrypt.
 */
const SEALED = 'enc:v1:'
/** Marks plain text that happens to start like a sealed value. */
const PLAIN = 'plain:v1:'

export const SEALED_COLUMNS = [
  ['finding_notes', 'body'],
  ['finding_notes', 'url'],
  ['finding_exceptions', 'justification'],
  ['finding_exceptions', 'decision_note'],
  ['ci_scans', 'findings'],
  ['outbox', 'payload'],
] as const

type Column = `${(typeof SEALED_COLUMNS)[number][0]}.${(typeof SEALED_COLUMNS)[number][1]}`

function keys() {
  const state = getLibraryEncryption()
  if (!state.enabled) return null
  // A configured key that cannot be used stops the operation rather than writing or guessing plain text.
  if ('error' in state) throw new Error(`The library encryption key is not usable: ${state.error}`)
  return state.keys
}

function envelopeOf(stored: string): Envelope | null {
  if (!stored.startsWith(SEALED)) return null
  try {
    const value = JSON.parse(stored.slice(SEALED.length)) as unknown
    return isEnvelope(value) ? value : null
  } catch {
    return null
  }
}

export function sealField(text: string, column: Column, id: string): string {
  const configured = keys()
  if (!configured) return text.startsWith(SEALED) || text.startsWith(PLAIN) ? `${PLAIN}${text}` : text
  return `${SEALED}${JSON.stringify(encryptRecord(text, `${column}:${id}`, configured.current))}`
}

export function openField(stored: string, column: Column, id: string): string {
  if (stored.startsWith(PLAIN)) return stored.slice(PLAIN.length)
  const envelope = envelopeOf(stored)
  if (!envelope) return stored
  const configured = keys()
  if (!configured) throw new Error('An encrypted value is stored but no library encryption key is configured.')
  return decryptRecord(envelope, `${column}:${id}`, configured)
}

/**
 * Encrypts plain values and re-encrypts values sealed with an older key, a batch per transaction. It can be stopped and
 * run again: every row is readable before and after its batch.
 */
export function resealFields(store: MetadataStore, { dryRun = false, batch = 200 } = {}): number {
  const configured = keys()
  if (!configured) throw new Error('No library encryption key is configured.')
  let changed = 0
  for (const [table, column] of SEALED_COLUMNS) {
    let after = 0
    for (;;) {
      const done = store.transaction((tx) => {
        const rows = tx.all<{ row: number; id: string; value: string }>(
          `SELECT rowid AS row, id, ${column} AS value FROM ${table} WHERE rowid > ? AND ${column} IS NOT NULL ORDER BY rowid LIMIT ?`,
          after,
          batch
        )
        for (const { row, id, value } of rows) {
          after = row
          if (envelopeOf(value)?.kid === configured.current.id) continue
          changed += 1
          const name = `${table}.${column}` as Column
          if (!dryRun) tx.run(`UPDATE ${table} SET ${column} = ? WHERE rowid = ?`, sealField(openField(value, name, id), name, id), row)
        }
        return rows.length < batch
      })
      if (done) break
    }
  }
  return changed
}
