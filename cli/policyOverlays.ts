import fs from 'node:fs'
import path from 'node:path'
import type { NamedPolicy } from '../src/lib/policyOverlay'
import { parseDeploymentPolicy, type ProjectConfig } from '../src/lib/projectConfig'

/** Reads the overlay files a project names in `extends`. A missing or invalid one stops the run. */
export function loadOverlays(config: ProjectConfig | undefined, configFile: string | undefined): NamedPolicy[] {
  return (config?.extends ?? []).map((name) => {
    const file = path.resolve(path.dirname(configFile ?? '.'), name)
    let json: unknown
    try {
      json = JSON.parse(fs.readFileSync(file, 'utf8'))
    } catch (error) {
      throw new Error(`${name}: cannot read policy overlay (${error instanceof Error ? error.message : String(error)})`)
    }
    const { policy, errors } = parseDeploymentPolicy(json)
    if (errors.length) throw new Error(`${name}: invalid policy overlay: ${errors.join('; ')}`)
    return { name, ...policy }
  })
}
