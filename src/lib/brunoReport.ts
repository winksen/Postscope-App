import type { Finding } from './auditor'
import type { ParsedCollection } from './parser'
import type { ReportSourceLocation } from './reportExport'
import { parseBrunoCollection, type BrunoInputFile } from './bruno/collection'
import { locateFindings } from './bruno/evidence'

const isEnvironmentPath = (path: string) => path.startsWith('environments/')

/**
 * The text a Bruno report's input digest is taken from: every collection file, sorted by path, with its text. The
 * environment files are left out, as they are for a Postman collection, whose environments are separate inputs.
 */
export function brunoSourceText(files: readonly BrunoInputFile[]): string {
  const collection = files
    .filter((file) => !isEnvironmentPath(file.path))
    .map((file) => [file.path, file.text] as const)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return JSON.stringify(collection)
}

/** The .bru file and line of each finding occurrence, for report locations. */
export function brunoReportLocations(
  files: readonly BrunoInputFile[],
  parsed: ParsedCollection,
  findings: readonly Finding[]
): ReportSourceLocation[] {
  const { sourceMap } = parseBrunoCollection([...files])
  return locateFindings(files, sourceMap, parsed, findings).map(({ findingId, requestId, file, line }) => ({
    findingId,
    ...(requestId ? { requestId } : {}),
    file,
    line,
  }))
}
