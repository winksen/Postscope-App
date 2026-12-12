import fs from 'node:fs'
import path from 'node:path'
import { evaluateCustomRules, type CustomFinding } from '../src/lib/customRules'
import type { ParsedCollection } from '../src/lib/parser'
import type { ProjectConfig } from '../src/lib/projectConfig'
import { MAX_PACK_CHARS, openRulePack, RulePackError } from '../src/lib/rulePackArtifact'

export interface TeamRuleResult {
  packs: Array<{ name: string; version: string; digest: string }>
  findings: CustomFinding[]
  truncated: boolean
}

/** Runs the project's own rules and its pinned packs. A pack that cannot be trusted stops the scan before analysis. */
export function loadTeamRules(config: ProjectConfig | undefined, configFile: string | undefined, appVersion: string) {
  const packs = (config?.pinnedRulePacks ?? []).map((pin) => {
    const file = path.resolve(path.dirname(configFile ?? '.'), pin.path)
    try {
      if (fs.statSync(file).size > MAX_PACK_CHARS * 4) throw new RulePackError('the pack is too large')
      return openRulePack(fs.readFileSync(file, 'utf8'), pin.digest, appVersion)
    } catch (error) {
      throw new RulePackError(`${pin.path}: ${error instanceof Error ? error.message : String(error)}`)
    }
  })
  const rules = [...(config?.customRules?.rules ?? []), ...packs.flatMap((pack) => pack.set.rules)]
  const twice = rules.find((rule, index) => rules.findIndex((other) => other.id === rule.id) !== index)
  if (twice) throw new RulePackError(`rule ${twice.id} is defined twice`)
  if (!rules.length) return undefined
  return (parsed: ParsedCollection): TeamRuleResult => ({
    packs: packs.map(({ name, version, digest }) => ({ name, version, digest })),
    ...evaluateCustomRules(parsed, rules),
  })
}
