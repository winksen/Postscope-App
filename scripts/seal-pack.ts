// Checks a rule pack draft (rules and examples) and writes its digest: npm run pack:seal -- <pack.json>
import { readFileSync, writeFileSync } from 'node:fs'
import { sealRulePack } from '../src/lib/rulePackArtifact'
import { readPackageVersion } from '../server/appVersion'

const file = process.argv[2]
if (!file) {
  console.error('Usage: npm run pack:seal -- <pack.json>')
  process.exit(2)
}
try {
  const pack = sealRulePack(JSON.parse(readFileSync(file, 'utf8')), readPackageVersion() ?? '0.0.0')
  writeFileSync(file, `${JSON.stringify(pack, null, 2)}\n`)
  console.log(
    `${pack.name} ${pack.version}: every example passed\nPin with: { "path": "${file.replace(/\\/g, '/')}", "digest": "${pack.digest}" }`
  )
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
}
