import { resolvePolicy, type PolicyLayer, type PolicyLayers, type PolicyResolution } from './policy'
import { isRuleId, RULES } from './rules'
import { OPTIONAL_PACK_IDS, packMode, rulePacksFromModes, type PackMode, type RulePackId } from './rulePacks'
import { severityRank, type Severity } from './severity'

/**
 * Organization overlays. An overlay is a reusable policy file in the deployment policy format (`defaults` and
 * `minimums`) that a project names in `extends`. Order, weakest first: deployment defaults, overlay defaults in the
 * listed order, project, local, then every minimum. Minimums only add up: an overlay can ask for more, never for less
 * than the deployment or another overlay already requires.
 */
export interface NamedPolicy {
  name: string
  defaults?: PolicyLayer
  minimums?: PolicyLayer
}

export interface ExplainedSetting {
  setting: string
  value: string
  /** The layer that decided it, e.g. `project` or `minimum from org.json`. */
  source: string
}

function mergeDefaults(layers: ReadonlyArray<PolicyLayer | undefined>): PolicyLayer | undefined {
  const present = layers.filter((layer): layer is PolicyLayer => !!layer)
  if (!present.length) return undefined
  const modes: Partial<Record<RulePackId, PackMode>> = {}
  const merged = present.reduce<PolicyLayer>((result, layer) => {
    for (const id of OPTIONAL_PACK_IDS) {
      const mode = packMode(layer.rulePacks, id)
      if (mode !== 'auto') modes[id] = mode
    }
    return {
      ...result,
      ...layer,
      disabledRules: [...new Set([...(result.disabledRules ?? []), ...(layer.disabledRules ?? [])])],
      severityOverrides: { ...result.severityOverrides, ...layer.severityOverrides },
      weights: { ...result.weights, ...layer.weights },
      privacy: { ...result.privacy, ...layer.privacy },
    }
  }, {})
  return { ...merged, rulePacks: rulePacksFromModes(modes) }
}

/** `first` outranks the rest, so it keeps its choice where two minimums disagree. Severities take the strictest. */
function combineMinimums(first: PolicyLayer | undefined, rest: ReadonlyArray<PolicyLayer | undefined>): PolicyLayer | undefined {
  const present = [first, ...rest].filter((layer): layer is PolicyLayer => !!layer)
  if (!present.length) return undefined
  const required = new Set(present.flatMap((layer) => layer.requiredRules ?? []))
  const severities: Record<string, Severity> = {}
  const modes: Partial<Record<RulePackId, PackMode>> = {}
  for (const layer of present) {
    for (const [rule, severity] of Object.entries(layer.severityOverrides ?? {}) as [string, Severity][])
      if (!severities[rule] || severityRank(severity) < severityRank(severities[rule])) severities[rule] = severity
    for (const id of OPTIONAL_PACK_IDS) {
      const mode = packMode(layer.rulePacks, id)
      if (mode !== 'auto' && (!modes[id] || mode === 'on')) modes[id] = mode
    }
  }
  // Only the outranking layer may switch a rule off for everyone, and never one that another minimum requires.
  const off = (first?.disabledRules ?? []).filter((rule) => !required.has(rule) || first?.requiredRules?.includes(rule))
  return {
    requiredRules: [...required].filter((rule) => !off.includes(rule)),
    disabledRules: off,
    severityOverrides: severities,
    rulePacks: rulePacksFromModes(modes),
    weights: Object.assign({}, ...[...present].reverse().map((layer) => layer.weights)),
    privacy: Object.assign({}, ...[...present].reverse().map((layer) => layer.privacy)),
  }
}

export interface OverlayResolution extends PolicyResolution {
  explanation: ExplainedSetting[]
}

export function resolveWithOverlays(layers: PolicyLayers, overlays: readonly NamedPolicy[] = []): OverlayResolution {
  const minimums = combineMinimums(
    layers.minimums,
    overlays.map((overlay) => overlay.minimums)
  )
  const resolution = resolvePolicy({
    ...layers,
    deployment: mergeDefaults([layers.deployment, ...overlays.map((overlay) => overlay.defaults)]),
    minimums,
  })
  const named: Array<[string, PolicyLayer | undefined]> = [
    ['deployment', layers.deployment],
    ...overlays.map((overlay): [string, PolicyLayer | undefined] => [overlay.name, overlay.defaults]),
    ['project', layers.project],
    ['local', layers.local],
  ]
  const floors: Array<[string, PolicyLayer | undefined]> = [
    ['deployment minimum', layers.minimums],
    ...overlays.map((overlay): [string, PolicyLayer | undefined] => [`minimum from ${overlay.name}`, overlay.minimums]),
  ]
  const sourceOf = (test: (layer: PolicyLayer) => boolean): string | undefined =>
    [...named].reverse().find(([, layer]) => layer && test(layer))?.[0]
  const floorOf = (test: (layer: PolicyLayer) => boolean): string | undefined => floors.find(([, layer]) => layer && test(layer))?.[0]

  const { audit, weights } = resolution.policy
  const explanation: ExplainedSetting[] = []
  const add = (setting: string, value: string, source: string | undefined) =>
    explanation.push({ setting, value, source: source ?? 'built-in default' })
  for (const rule of [...(audit.disabledRules ?? [])].sort())
    add(
      `rule ${rule}`,
      'disabled',
      floorOf((layer) => !!layer.disabledRules?.includes(rule)) ?? sourceOf((layer) => !!layer.disabledRules?.includes(rule))
    )
  for (const rule of [...(minimums?.requiredRules ?? [])].sort())
    add(
      `rule ${rule}`,
      'required',
      floorOf((layer) => !!layer.requiredRules?.includes(rule))
    )
  const severities: Record<string, string> = {}
  for (const [rule] of Object.entries(minimums?.severityOverrides ?? {})) if (isRuleId(rule)) severities[rule] = RULES[rule].severity
  Object.assign(severities, audit.severityOverrides)
  for (const [rule, severity] of Object.entries(severities).sort())
    add(
      `severity ${rule}`,
      severity,
      floorOf((layer) => layer.severityOverrides?.[rule] === severity) ?? sourceOf((layer) => layer.severityOverrides?.[rule] === severity)
    )
  for (const id of OPTIONAL_PACK_IDS) {
    const mode = packMode(audit.rulePacks, id)
    if (mode !== 'auto')
      add(
        `pack ${id}`,
        mode,
        floorOf((layer) => packMode(layer.rulePacks, id) === mode) ?? sourceOf((layer) => packMode(layer.rulePacks, id) === mode)
      )
  }
  for (const key of ['critical', 'warning', 'info'] as const)
    add(
      `weight ${key}`,
      String(weights[key]),
      floorOf((layer) => layer.weights?.[key] !== undefined) ?? sourceOf((layer) => layer.weights?.[key] !== undefined)
    )
  return { ...resolution, explanation }
}

export const explanationLines = (explanation: readonly ExplainedSetting[]): string[] =>
  explanation.map((entry) => `${entry.setting}: ${entry.value} (${entry.source})`)
