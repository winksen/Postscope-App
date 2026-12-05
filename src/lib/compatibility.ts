import { CAPABILITIES, postmanAdapter, type AdapterInfo, type Capability, type Support } from './formatAdapter'
import { brunoAdapterInfo } from './bruno/collection'

/**
 * The support table. It is generated from the adapters' own capability declarations, so the documentation cannot drift from
 * what the code says, and a format that reads less than Postman shows its gaps instead of looking equal.
 */
export interface FormatRow {
  id: string
  name: string
  /** Versions read, stated as the pinned ones. */
  versions: string
  capabilities: Record<Capability, Support>
  notes: Partial<Record<Capability, string>>
  /** What is promised about writing files back. */
  roundTrip: string
}

const OPENAPI_CAPABILITIES = Object.fromEntries(CAPABILITIES.map((capability) => [capability, 'none'])) as Record<Capability, Support>

export const OPENAPI_ROW: FormatRow = {
  id: 'openapi',
  name: 'OpenAPI description',
  versions: '3.0.x and 3.1.x (JSON and YAML), local files only',
  capabilities: { ...OPENAPI_CAPABILITIES, requests: 'partial', auth: 'partial', sourcePointers: 'full' },
  notes: {
    requests: 'a contract, not requests: compared with a collection for matching, auth drift and example checks',
    auth: 'declared security is compared with the collection configuration',
    bodies: 'schemas are used for example checks only',
  },
  roundTrip: 'Read only. Never rewritten.',
}

const row = (info: AdapterInfo, versions: string, roundTrip: string): FormatRow => ({
  id: info.id,
  name: info.name,
  versions,
  capabilities: info.capabilities,
  notes: info.notes,
  roundTrip,
})

export const FORMAT_ROWS: FormatRow[] = [
  row(
    postmanAdapter.info,
    'Collection v2.0 and v2.1; environments and globals exports',
    'Repairs rewrite the exported JSON; unrelated content is preserved and every change is verified.'
  ),
  row(
    brunoAdapterInfo,
    '.bru files with bruno.json version "1"',
    'Files are never rewritten by the Postman repair engine. Only a header or auth value can become a variable, as a verified single line edit; other fixes are manual.'
  ),
  OPENAPI_ROW,
]

const SYMBOL: Record<Support, string> = { full: 'Full', partial: 'Partial', none: 'No' }

export function compatibilityMarkdown(): string {
  const lines = [
    '| Capability | ' + FORMAT_ROWS.map((r) => r.name).join(' | ') + ' |',
    '|---|' + FORMAT_ROWS.map(() => '---').join('|') + '|',
  ]
  for (const capability of CAPABILITIES)
    lines.push(`| ${capability} | ${FORMAT_ROWS.map((r) => SYMBOL[r.capabilities[capability]]).join(' | ')} |`)
  lines.push('', '### Versions', '', ...FORMAT_ROWS.map((r) => `- **${r.name}**: ${r.versions}`))
  lines.push('', '### Round trip', '', ...FORMAT_ROWS.map((r) => `- **${r.name}**: ${r.roundTrip}`))
  lines.push('', '### Gaps', '')
  for (const r of FORMAT_ROWS) {
    const gaps = CAPABILITIES.filter((capability) => r.capabilities[capability] !== 'full')
    if (gaps.length === 0) lines.push(`- **${r.name}**: none`)
    else
      for (const capability of gaps)
        lines.push(`- **${r.name}**, ${capability} (${r.capabilities[capability]}): ${r.notes[capability] ?? 'not read'}`)
  }
  return lines.join('\n')
}
