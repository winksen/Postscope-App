import type { ParsedCollection } from './parser'
import type { ParsedEnvironment } from './environment'
import { canonicalJson } from './canonicalJson'
import { sha256Hex } from './sha256'

/**
 * The ordered inputs a scan was made from: the collection, then each environment and globals file, with nonsecret
 * identifiers (name, sha256, size). Together with the environment selection it makes a scan reproducible: the same manifest
 * gives the same result in the browser and in the CLI, and a result never silently resolves against a different environment.
 */
export type InputRole = 'collection' | 'environment' | 'globals'
export type SelectionHow = 'requested' | 'default' | 'only' | 'none' | 'unresolved'

export interface InputRef {
  role: InputRole
  name: string
  sha256: string
  bytes: number
}

export interface EnvironmentSelection {
  requested?: string
  active?: string
  how: SelectionHow
}

export interface InputManifest {
  inputs: InputRef[]
  selection: EnvironmentSelection
  /** Inputs or choices that could not be honoured. A result with any of these is not reproducible and cannot pass a gate. */
  unresolved: string[]
  /** Digest of the roles, hashes and selection (names are labels and do not count). */
  digest: string
}

const encoder = new TextEncoder()

function ref(role: InputRole, name: string, text: string): InputRef {
  return { role, name, sha256: sha256Hex(text), bytes: encoder.encode(text).length }
}

/** Picks an environment by name. An unknown or ambiguous name selects nothing; it never falls back to another environment. */
export function selectEnvironment(parsed: ParsedCollection, requested: string): { parsed: ParsedCollection; found: boolean } {
  const candidates = (parsed.environments ?? [])
    .map((environment, index) => ({ environment, index }))
    .filter((item) => item.environment.kind === 'environment')
  const exact = candidates.filter((item) => item.environment.name === requested)
  const loose = exact.length ? exact : candidates.filter((item) => item.environment.name.toLowerCase() === requested.toLowerCase())
  if (loose.length === 1) return { parsed: { ...parsed, activeEnvironment: loose[0].index }, found: true }
  return { parsed: { ...parsed, activeEnvironment: undefined }, found: false }
}

export interface ManifestInput {
  parsed: ParsedCollection
  collectionName?: string
  sourceText: string
  /** Raw texts in the order they were supplied, with the label to show for each. */
  environmentTexts?: readonly string[]
  environmentLabels?: readonly string[]
  /** The environment the person or the manifest asked for, by name. */
  requested?: string
  /** Extra unresolved notes from the caller (a file that could not be read). */
  unresolved?: readonly string[]
}

export function buildInputManifest(input: ManifestInput): InputManifest {
  const environments: readonly ParsedEnvironment[] = input.parsed.environments ?? []
  const texts = input.environmentTexts ?? []
  const inputs: InputRef[] = [ref('collection', input.collectionName ?? input.parsed.name, input.sourceText)]
  const unresolved = [...(input.unresolved ?? [])]
  texts.forEach((text, index) => {
    const parsedEnvironment = texts.length === environments.length ? environments[index] : undefined
    const label = input.environmentLabels?.[index] ?? parsedEnvironment?.name ?? `environment ${index + 1}`
    inputs.push(ref(parsedEnvironment?.kind === 'globals' ? 'globals' : 'environment', label, text))
  })
  if (texts.length > environments.length) unresolved.push(`${texts.length - environments.length} environment file(s) could not be read`)

  const active = input.parsed.activeEnvironment === undefined ? undefined : environments[input.parsed.activeEnvironment]
  const selectable = environments.filter((environment) => environment.kind === 'environment')
  let how: SelectionHow
  if (input.requested !== undefined) {
    how = active && active.name.toLowerCase() === input.requested.toLowerCase() ? 'requested' : 'unresolved'
    if (how === 'unresolved')
      unresolved.push(`environment "${input.requested}" was requested but is not among the inputs; none was applied`)
  } else if (selectable.length === 0) how = 'none'
  else if (selectable.length === 1) how = 'only'
  else how = 'default'

  const selection: EnvironmentSelection = {
    ...(input.requested !== undefined ? { requested: input.requested } : {}),
    ...(active ? { active: active.name } : {}),
    how,
  }
  const digest = sha256Hex(
    canonicalJson({ inputs: inputs.map((item) => [item.role, item.sha256]), selection: [selection.active ?? null, how] })
  ).slice(0, 16)
  return { inputs, selection, unresolved, digest }
}

/** A manifest file for the CLI: ordered inputs, optionally pinned by sha256, and the environment to apply. */
export interface ManifestFile {
  collection?: { file: string; sha256?: string }
  environments: { file: string; sha256?: string; globals: boolean }[]
  activeEnvironment?: string
}

export function parseManifestFile(text: string): ManifestFile {
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    throw new Error('the manifest is not valid JSON')
  }
  if (!json || typeof json !== 'object') throw new Error('the manifest must be an object')
  const source = json as Record<string, unknown>
  const entry = (value: unknown, label: string): { file: string; sha256?: string } => {
    if (typeof value === 'string') return { file: value }
    if (value && typeof value === 'object' && typeof (value as { file?: unknown }).file === 'string') {
      const sha = (value as { sha256?: unknown }).sha256
      if (sha !== undefined && (typeof sha !== 'string' || !/^[a-f0-9]{64}$/i.test(sha)))
        throw new Error(`${label}: sha256 must be 64 hex characters`)
      return { file: (value as { file: string }).file, ...(typeof sha === 'string' ? { sha256: sha.toLowerCase() } : {}) }
    }
    throw new Error(`${label}: expected a file path or { file, sha256 }`)
  }
  const environments: ManifestFile['environments'] = []
  const list = source.environments === undefined ? [] : source.environments
  if (!Array.isArray(list)) throw new Error('environments must be a list')
  list.forEach((item, index) => environments.push({ ...entry(item, `environments[${index}]`), globals: false }))
  const globals = source.globals === undefined ? [] : source.globals
  if (!Array.isArray(globals)) throw new Error('globals must be a list')
  globals.forEach((item, index) => environments.push({ ...entry(item, `globals[${index}]`), globals: true }))
  if (source.activeEnvironment !== undefined && typeof source.activeEnvironment !== 'string')
    throw new Error('activeEnvironment must be a name')
  return {
    ...(source.collection !== undefined ? { collection: entry(source.collection, 'collection') } : {}),
    environments,
    ...(typeof source.activeEnvironment === 'string' ? { activeEnvironment: source.activeEnvironment } : {}),
  }
}

/** Lines for the text and Markdown reports. */
export function manifestLines(manifest: InputManifest): string[] {
  const lines = manifest.inputs.map((item) => `${item.role} ${item.name} sha256 ${item.sha256.slice(0, 12)} (${item.bytes} bytes)`)
  const { selection } = manifest
  lines.push(
    selection.active ? `environment applied: ${selection.active} (${selection.how})` : `environment applied: none (${selection.how})`
  )
  for (const item of manifest.unresolved) lines.push(`unresolved: ${item}`)
  return lines
}
