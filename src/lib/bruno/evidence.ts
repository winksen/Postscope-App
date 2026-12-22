import { parseBru, type BruBlock } from './parse'
import type { BrunoInputFile, BrunoSource } from './collection'
import type { Finding } from '../auditor'
import type { ParsedCollection } from '../parser'

/**
 * Evidence and repair boundaries for Bruno collections.
 *
 * Evidence: a finding is linked to the file and line of the value it is about, with a masked preview. Nothing here prints a
 * full secret.
 *
 * Repair: PostScope never rewrites a Bruno file through the Postman repair engine (the collection it analyzed was derived from
 * the files, so writing it back would destroy them). The only edit offered is a proven text preserving one: the value on a single
 * `key: value` line of a header or an auth block becomes a `{{variable}}`. Every other fix is manual guidance. An edit is
 * applied to text in memory, verified (same line count, every other byte equal, the old value as expected) and returned; writing
 * the file stays the caller's explicit decision.
 */
export interface BrunoLocation {
  findingId: string
  requestId?: string
  file: string
  line: number
  /** Where in the file the line is: the request block, or the entry that holds the value. */
  precision: 'entry' | 'request'
  /** Masked preview from the finding, never the full value. */
  preview?: string
  location: string
}

type Located = { file: string; line: number; block: string; key: string }

function entryFor(blocks: BruBlock[], names: string[], keys: string[]): Located | null {
  for (const block of blocks) {
    if (!names.includes(block.name)) continue
    for (const entry of block.entries)
      if (keys.some((key) => entry.key.toLowerCase() === key.toLowerCase()))
        return { file: '', line: entry.line, block: block.name, key: entry.key }
  }
  return null
}

/** The line of the entry a finding location points at, inside one `.bru` file. */
export function locateEntry(file: BrunoInputFile, location: string): { line: number; block: string; key: string } | null {
  // A value in a body or a script is not on an entry line: its words (password, token) must not pull it onto an auth line.
  if (/^(?:body\b|(?:pre-request|post-response|test)?\s*script\b|(?:pre-request|post-response|test)\b)/i.test(location.trim())) return null
  const blocks = parseBru(file.path, file.text).blocks
  const header = /^header\s+(.+)$/i.exec(location.trim())
  if (header) {
    const found = entryFor(blocks, ['headers'], [header[1].trim()])
    if (found) return found
  }
  if (/auth|bearer|token|password|basic/i.test(location)) {
    const found = entryFor(blocks, ['auth:bearer', 'auth:basic', 'auth:apikey'], ['token', 'password', 'value'])
    if (found) return found
  }
  const query = /^(?:query\s+(?:parameter|param)|url\s+parameter)\s+(.+)$/i.exec(location.trim())
  if (query) {
    const found = entryFor(blocks, ['params:query'], [query[1].trim()])
    if (found) return found
  }
  if (/url|host/i.test(location)) {
    const verb = blocks.find((block) => block.entries.some((entry) => entry.key === 'url'))
    const entry = verb?.entries.find((candidate) => candidate.key === 'url')
    if (verb && entry) return { line: entry.line, block: verb.name, key: 'url' }
  }
  return null
}

export function locateFindings(
  files: readonly BrunoInputFile[],
  sourceMap: Record<string, BrunoSource>,
  parsed: ParsedCollection,
  findings: readonly Finding[]
): BrunoLocation[] {
  const byRequest = new Map(parsed.requests.map((request) => [request.id, request]))
  const byPath = new Map(files.map((file) => [file.path, file]))
  const out: BrunoLocation[] = []
  for (const finding of findings) {
    for (const evidence of finding.evidence ?? []) {
      const request = evidence.requestId ? byRequest.get(evidence.requestId) : undefined
      const source = request ? sourceMap[request.pointer] : undefined
      if (!source) continue
      const file = byPath.get(source.file)
      const exact = file ? locateEntry(file, evidence.location) : null
      out.push({
        findingId: finding.id,
        requestId: evidence.requestId,
        file: source.file,
        line: exact?.line ?? source.line,
        precision: exact ? 'entry' : 'request',
        ...(evidence.preview ? { preview: evidence.preview } : {}),
        location: evidence.location,
      })
    }
  }
  return out
}

export interface BrunoEdit {
  file: string
  /** 1-based line of the `key: value` entry. */
  line: number
  key: string
  variable: string
}

export interface BrunoRepairPlan {
  /** Text preserving edits that are safe to offer. */
  safe: Array<BrunoEdit & { block: string }>
  /** Findings that need a person, with what to do. */
  manual: Array<{ findingId: string; file: string; line: number; guidance: string }>
}

const VARIABLE_FOR_KEY: Record<string, string> = { token: 'token', password: 'password', value: 'apiKey' }
const SAFE_BLOCKS = new Set(['headers', 'auth:bearer', 'auth:basic', 'auth:apikey'])
const isVariable = (value: string) => /^\s*\{\{[^}]+\}\}\s*$/.test(value)

function variableName(key: string, block: string): string {
  if (block !== 'headers') return VARIABLE_FOR_KEY[key.toLowerCase()] ?? 'secret'
  const cleaned = key.replace(/[^A-Za-z0-9]+(.)?/g, (_, next: string | undefined) => (next ? next.toUpperCase() : ''))
  return cleaned ? cleaned[0].toLowerCase() + cleaned.slice(1) : 'secret'
}

export function planBrunoRepairs(files: readonly BrunoInputFile[], locations: readonly BrunoLocation[]): BrunoRepairPlan {
  const byPath = new Map(files.map((file) => [file.path, file]))
  const plan: BrunoRepairPlan = { safe: [], manual: [] }
  const seen = new Set<string>()
  for (const location of locations) {
    const file = byPath.get(location.file)
    const key = `${location.file}:${location.line}`
    if (location.precision === 'entry' && file) {
      const blocks = parseBru(file.path, file.text).blocks
      const holder = blocks.find((block) => block.entries.some((entry) => entry.line === location.line))
      const entry = holder?.entries.find((candidate) => candidate.line === location.line)
      if (holder && entry && SAFE_BLOCKS.has(holder.name) && !entry.disabled && entry.value.trim() && !isVariable(entry.value)) {
        if (!seen.has(key)) {
          seen.add(key)
          plan.safe.push({
            file: location.file,
            line: location.line,
            key: entry.key,
            block: holder.name,
            variable: variableName(entry.key, holder.name),
          })
        }
        continue
      }
    }
    plan.manual.push({
      findingId: location.findingId,
      file: location.file,
      line: location.line,
      guidance: `Review ${location.file} line ${location.line} (${location.location}). Move the value to a Bruno environment secret or a secret provider and reference it as a variable; PostScope does not edit this kind of location.`,
    })
  }
  return plan
}

export interface EditResult {
  ok: boolean
  text: string
  reason?: string
}

/**
 * Applies one planned edit to the file text and verifies it. Only the value after `key:` on that line changes: the line
 * count, line endings, indentation, key and every other line stay identical, otherwise nothing is returned as changed.
 */
export function applyBrunoEdit(text: string, edit: BrunoEdit, expectedOldValue?: string): EditResult {
  const parts = text.split(/(\r?\n)/)
  const index = (edit.line - 1) * 2
  const line = parts[index]
  if (line === undefined) return { ok: false, text, reason: 'The line does not exist.' }
  const match = /^(\s*~?\s*)([^:]+?)(\s*:\s?)(.*)$/.exec(line)
  if (!match || match[2].trim() !== edit.key) return { ok: false, text, reason: 'The line is not the expected entry.' }
  if (match[1].includes('~')) return { ok: false, text, reason: 'The entry is disabled.' }
  if (expectedOldValue !== undefined && match[4].trimEnd() !== expectedOldValue)
    return { ok: false, text, reason: 'The value changed since the plan was made.' }
  if (isVariable(match[4]) || !match[4].trim()) return { ok: false, text, reason: 'The value is already a variable or empty.' }
  const next = [...parts]
  next[index] = `${match[1]}${match[2]}${match[3]}{{${edit.variable}}}`
  const result = next.join('')
  const before = text.split(/\r?\n/)
  const after = result.split(/\r?\n/)
  const changed = after.reduce((count, row, i) => count + (row === before[i] ? 0 : 1), 0)
  if (after.length !== before.length || changed !== 1) return { ok: false, text, reason: 'The edit would change more than the one value.' }
  return { ok: true, text: result }
}
