/// <reference lib="webworker" />
import type { ParsedCollection } from '../lib/parser'
import { runAuditDetailed, type AuditOptions } from '../lib/auditor'
import { withActiveEnvironment } from '../lib/environment'
import { compactParsed } from '../lib/compactResult'
import { buildSourceLocations, parseLoadedInput, type LoadedInput } from '../lib/loadedInput'
import type { AdapterInfo } from '../lib/formatAdapter'
import type { BrunoInputFile, BrunoSource } from '../lib/bruno/collection'

/** `main` is the collection on screen, `reference` the older version on the Compare page. */
type Slot = 'main' | 'reference'

type WorkerRequest =
  | {
      type?: 'analyze'
      id: number
      slot?: Slot
      /** What was loaded: Postman text with its environment exports, or the files of a Bruno folder. */
      input: LoadedInput
      options?: AuditOptions
      activeEnvironment?: number
    }
  | {
      /** Re-run the audit on the collection this worker parsed last (rule settings or environment changed). */
      type: 'audit'
      id: number
      slot?: Slot
      options?: AuditOptions
      activeEnvironment?: number
    }

const ctx = self as unknown as DedicatedWorkerGlobalScope

interface Cached {
  parsed: ParsedCollection
  adapter: AdapterInfo
  bruno?: { files: BrunoInputFile[]; sourceMap: Record<string, BrunoSource> }
}

/** The full parsed collections. The page only receives compact copies, so audits must start from these. */
const cacheBySlot = new Map<Slot, Cached>()

ctx.onmessage = (event: MessageEvent<WorkerRequest>) => {
  const message = event.data
  const slot = message.slot ?? 'main'
  try {
    let entry: Cached
    if (message.type === 'audit') {
      const cached = cacheBySlot.get(slot)
      if (!cached) {
        ctx.postMessage({ id: message.id, ok: false, cacheMiss: true, error: 'No analysis to audit again' })
        return
      }
      entry =
        message.activeEnvironment === undefined
          ? cached
          : { ...cached, parsed: withActiveEnvironment(cached.parsed, message.activeEnvironment) }
    } else {
      const { parsed, adapter, bruno } = parseLoadedInput(message.input, message.activeEnvironment)
      entry = {
        parsed,
        adapter,
        ...(bruno && message.input.format === 'bruno' ? { bruno: { files: message.input.files, sourceMap: bruno.sourceMap } } : {}),
      }
    }
    cacheBySlot.set(slot, entry)
    ctx.postMessage({ id: message.id, progress: 'audit' })
    const { findings, suppressed } = runAuditDetailed(entry.parsed, message.options)
    ctx.postMessage({ id: message.id, progress: 'score' })
    ctx.postMessage({
      id: message.id,
      ok: true,
      parsed: compactParsed(entry.parsed),
      findings,
      suppressed,
      adapter: entry.adapter,
      ...(entry.bruno ? { sourceLocations: buildSourceLocations(entry.bruno.files, entry.bruno.sourceMap, entry.parsed, findings) } : {}),
    })
  } catch (error) {
    ctx.postMessage({ id: message.id, ok: false, error: error instanceof Error ? error.message : 'Analysis failed' })
  }
}
