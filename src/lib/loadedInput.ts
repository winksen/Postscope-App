import { parseCollection, type ParsedCollection } from './parser'
import { attachEnvironments, withActiveEnvironment } from './environment'
import { postmanAdapter, type AdapterInfo } from './formatAdapter'
import type { Finding } from './auditor'
import { locateFindings } from './bruno/evidence'
import { brunoAdapter, parseBrunoCollection, type BrunoInputFile, type BrunoSource } from './bruno/collection'

/** What the user loaded: a Postman collection with its environment exports, or the files of a Bruno collection folder. */
export type LoadedInput =
  | { format: 'postman'; rawJson: string; environments: string[] }
  | { format: 'bruno'; name: string; files: BrunoInputFile[]; environment?: string }

const encoder = new TextEncoder()
const bytesOf = (text: string) => encoder.encode(text).length

/** UTF-8 bytes of every text the input holds. */
export function loadedInputBytes(input: LoadedInput): number {
  if (input.format === 'postman') return input.environments.reduce((sum, text) => sum + bytesOf(text), bytesOf(input.rawJson))
  return input.files.reduce((sum, file) => sum + bytesOf(file.text), 0)
}

export interface ParsedLoadedInput {
  parsed: ParsedCollection
  adapter: AdapterInfo
  bruno?: { sourceMap: Record<string, BrunoSource> }
}

/** Parses the input with the adapter for its format. Throws on text that is not a collection. */
export function parseLoadedInput(input: LoadedInput, activeEnvironment?: number): ParsedLoadedInput {
  if (input.format === 'postman') {
    let parsed = attachEnvironments(parseCollection(JSON.parse(input.rawJson) as unknown), input.environments)
    if (activeEnvironment !== undefined) parsed = withActiveEnvironment(parsed, activeEnvironment)
    return { parsed, adapter: postmanAdapter.info }
  }
  let { parsed } = brunoAdapter.parse({ format: 'bruno', files: input.files, environment: input.environment })
  if (activeEnvironment !== undefined) parsed = withActiveEnvironment(parsed, activeEnvironment)
  return { parsed, adapter: brunoAdapter.info, bruno: { sourceMap: parseBrunoCollection(input.files).sourceMap } }
}

/** Where a finding was found in the source files; only formats made of several files have it (Bruno). */
export type SourceLocations = Record<string, { file: string; line: number; precision: 'entry' | 'request' }>

/** Locations by finding id; the first location of a finding is the one shown. */
export function buildSourceLocations(
  files: readonly BrunoInputFile[],
  sourceMap: Record<string, BrunoSource>,
  parsed: ParsedCollection,
  findings: readonly Finding[]
): SourceLocations {
  const out: SourceLocations = {}
  for (const location of locateFindings(files, sourceMap, parsed, findings))
    out[location.findingId] ??= { file: location.file, line: location.line, precision: location.precision }
  return out
}
