import { canonicalJson } from './canonicalJson'
import { parseCustomRules, type CustomRuleSet } from './customRules'
import { parseExamples, runExamples, type RuleExample } from './ruleWorkbench'
import { sha256Hex } from './sha256'

/**
 * A rule pack is one local JSON file: declarative rules, their examples and the oldest PostScope version that can run
 * them, sealed with a digest. A project pins the pack by that digest, so a scan either runs exactly the reviewed rules
 * or stops. Nothing here downloads anything.
 */
export const RULE_PACK_VERSION = 1
export const MAX_PACK_CHARS = 500_000

export interface RulePackArtifact {
  packVersion: typeof RULE_PACK_VERSION
  name: string
  version: string
  minVersion: string
  rules: unknown[]
  examples: RuleExample[]
  digest: string
}

export interface PinnedPack {
  /** Path relative to the project config file. */
  path: string
  digest: string
}

export interface LoadedPack {
  name: string
  version: string
  digest: string
  set: CustomRuleSet
}

export class RulePackError extends Error {}

const KEYS = new Set(['packVersion', 'name', 'version', 'minVersion', 'rules', 'examples', 'digest'])
const NAME = /^[a-z][a-z0-9-]{1,48}$/
const SEMVER = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/
const DIGEST = /^sha256:[0-9a-f]{64}$/

export function packDigest(pack: object): string {
  const rest: Record<string, unknown> = { ...(pack as Record<string, unknown>) }
  delete rest.digest
  return `sha256:${sha256Hex(canonicalJson(rest))}`
}

export function parsePinnedPacks(input: unknown): { pins: PinnedPack[]; errors: string[] } {
  const errors: string[] = []
  const pins: PinnedPack[] = []
  if (!Array.isArray(input) || input.length > 20) return { pins, errors: ['"pinnedRulePacks" must be a list of up to 20 packs'] }
  input.forEach((entry: unknown, index) => {
    const raw = (entry && typeof entry === 'object' ? entry : {}) as Record<string, unknown>
    const file = typeof raw.path === 'string' ? raw.path : ''
    // Local and relative only: no address, no drive letter, no leaving the project folder.
    if (!file || file.length > 300 || /^([a-z][a-z0-9+.-]*:|[\\/])/i.test(file) || file.split(/[\\/]/).includes('..'))
      errors.push(`"pinnedRulePacks[${index}].path" must be a relative path inside the project`)
    else if (typeof raw.digest !== 'string' || !DIGEST.test(raw.digest))
      errors.push(`"pinnedRulePacks[${index}].digest" must be "sha256:" and 64 hex characters`)
    else pins.push({ path: file, digest: raw.digest })
  })
  return { pins, errors }
}

export function compareVersions(a: string, b: string): number {
  const left = a.split('.').map(Number)
  const right = b.split('.').map(Number)
  for (let i = 0; i < 3; i += 1) if ((left[i] ?? 0) !== (right[i] ?? 0)) return (left[i] ?? 0) - (right[i] ?? 0)
  return 0
}

/** Verifies the pin, the compatibility constraint, the rules and every example. Throws `RulePackError` on any failure. */
export function openRulePack(text: string, pin: string, appVersion: string): LoadedPack {
  if (text.length > MAX_PACK_CHARS) throw new RulePackError('the pack is too large')
  let raw: Record<string, unknown>
  try {
    raw = JSON.parse(text) as Record<string, unknown>
  } catch {
    throw new RulePackError('the pack is not valid JSON')
  }
  if (!raw || typeof raw !== 'object') throw new RulePackError('the pack must be an object')
  const digest = packDigest(raw)
  if (digest !== pin || raw.digest !== pin)
    throw new RulePackError(`the pack does not match the pinned digest (file is ${digest.slice(0, 19)}, pin is ${pin.slice(0, 19)})`)
  for (const key of Object.keys(raw)) if (!KEYS.has(key)) throw new RulePackError(`unknown key "${key}"`)
  if (raw.packVersion !== RULE_PACK_VERSION) throw new RulePackError(`"packVersion" must be ${RULE_PACK_VERSION}`)
  const { name, version, minVersion } = raw
  if (typeof name !== 'string' || !NAME.test(name)) throw new RulePackError('"name" must be lower case words with dashes')
  if (typeof version !== 'string' || !SEMVER.test(version)) throw new RulePackError('"version" must be like 1.0.0')
  if (typeof minVersion !== 'string' || !SEMVER.test(minVersion)) throw new RulePackError('"minVersion" must be like 0.5.34')
  if (SEMVER.test(appVersion) && compareVersions(appVersion, minVersion) < 0)
    throw new RulePackError(`${name} needs PostScope ${minVersion} or newer, this is ${appVersion}`)
  const rules = parseCustomRules(raw.rules)
  if (!rules.ok) throw new RulePackError(rules.errors.join('; '))
  const examples = parseExamples(raw.examples ?? [])
  if (!examples.ok) throw new RulePackError(examples.errors.join('; '))
  const failed = runExamples(rules.set, examples.examples).find((result) => result.outcome !== 'ok')
  if (failed) throw new RulePackError(`example "${failed.name}" for ${failed.rule} failed: ${failed.outcome}`)
  return { name, version, digest, set: rules.set }
}

/** Adds the digest to a draft pack and checks the result, for the author who publishes it. */
export function sealRulePack(draft: unknown, appVersion: string): RulePackArtifact {
  const pack = { ...(draft as Record<string, unknown>) }
  pack.digest = packDigest(pack)
  openRulePack(JSON.stringify(pack), pack.digest as string, appVersion)
  return pack as unknown as RulePackArtifact
}
