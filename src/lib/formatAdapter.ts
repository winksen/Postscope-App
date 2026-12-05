import { parseCollection, type ParsedCollection } from './parser'

/**
 * What a format adapter says about itself. The analysis is only as complete as the adapter's understanding of its input, so
 * every capability is stated, and anything that is not `full` is listed as a gap in the coverage of every result made with
 * the adapter. A format with fewer capabilities than Postman can therefore never be mistaken for a fully checked result.
 */
export const CAPABILITIES = [
  'requests',
  'folders',
  'auth',
  'headers',
  'bodies',
  'scripts',
  'variables',
  'environments',
  'savedResponses',
  'sourcePointers',
  'repair',
] as const
export type Capability = (typeof CAPABILITIES)[number]
export type Support = 'full' | 'partial' | 'none'

export interface AdapterInfo {
  id: string
  name: string
  /** File shapes it reads, for messages. */
  formats: string[]
  capabilities: Record<Capability, Support>
  /** Notes for capabilities that are not `full`: what exactly is missing. */
  notes: Partial<Record<Capability, string>>
}

export interface AdapterResult {
  adapter: AdapterInfo
  parsed: ParsedCollection
  /** Parse warnings in the adapter's words (also present on `parsed.parseWarnings`). */
  warnings: string[]
}

export interface FormatAdapter {
  info: AdapterInfo
  /** True when this adapter recognizes the document. It must not throw. */
  detect(json: unknown): boolean
  /** Normalizes the document. Throws an `Error` with a clear message when it cannot. */
  parse(json: unknown): AdapterResult
}

const FULL = Object.fromEntries(CAPABILITIES.map((capability) => [capability, 'full'])) as Record<Capability, Support>

export const postmanAdapter: FormatAdapter = {
  info: {
    id: 'postman',
    name: 'Postman collection',
    formats: ['Postman Collection v2.0 and v2.1 JSON', 'PostScope library records that wrap one'],
    capabilities: { ...FULL },
    notes: {},
  },
  detect(json) {
    return typeof json === 'object' && json !== null && Array.isArray((json as { item?: unknown }).item)
  },
  // The existing parser API is unchanged: the adapter only adds the description around it.
  parse(json) {
    const parsed = parseCollection(json)
    return { adapter: postmanAdapter.info, parsed, warnings: [...(parsed.parseWarnings ?? [])] }
  },
}

const ADAPTERS: FormatAdapter[] = [postmanAdapter]

/** Registers an adapter for the formats added after Postman. Ids are unique. */
export function registerAdapter(adapter: FormatAdapter): void {
  if (ADAPTERS.some((existing) => existing.info.id === adapter.info.id))
    throw new Error(`An adapter named "${adapter.info.id}" is already registered.`)
  ADAPTERS.push(adapter)
}

export function listAdapters(): AdapterInfo[] {
  return ADAPTERS.map((adapter) => adapter.info)
}

/** The adapters that recognize the document. More than one is ambiguous and the caller must ask which was meant. */
export function detectAdapters(json: unknown): FormatAdapter[] {
  return ADAPTERS.filter((adapter) => {
    try {
      return adapter.detect(json)
    } catch {
      return false
    }
  })
}

/** Capabilities the adapter does not fully support, in a fixed order, each with its note. */
export function unsupportedCapabilities(info: AdapterInfo): Array<{ capability: Capability; support: Support; note: string }> {
  return CAPABILITIES.filter((capability) => info.capabilities[capability] !== 'full').map((capability) => ({
    capability,
    support: info.capabilities[capability],
    note: info.notes[capability] ?? (info.capabilities[capability] === 'none' ? 'not read' : 'read in part'),
  }))
}

/** Coverage gaps for an adapter: one line per capability that is not fully supported. Empty for a complete adapter. */
export function adapterGaps(info: AdapterInfo): string[] {
  return unsupportedCapabilities(info).map(
    ({ capability, support, note }) =>
      `${info.name}: ${capability} ${support === 'none' ? 'is not analyzed' : 'is only partly analyzed'} (${note})`
  )
}

/**
 * Whether the Postman repair engine may write its result back as the user's file. It rewrites the whole document, so it is only
 * safe for an adapter whose analyzed document is the file itself. Any other adapter must use its own text preserving edits.
 */
export function canUsePostmanRepair(info: AdapterInfo): { ok: true } | { ok: false; reason: string } {
  if (info.id === 'postman') return { ok: true }
  return {
    ok: false,
    reason: `${info.name} files are not rewritten by the Postman repair engine. Use the manual guidance or the ${info.name} text edits.`,
  }
}
