import type { ParsedCollection } from './parser'

/** What static analysis could not cover in one collection. Nothing here is a finding: it limits what a clean result means. */
export interface AnalysisLimits {
  /** Parser warnings about skipped, truncated or malformed parts of the export. */
  warnings: string[]
  /** Requests of a protocol the checks only partly understand, by protocol. */
  unsupportedProtocols: Record<string, number>
  /** Scripts that use constructs a static check cannot follow (dynamic evaluation, dynamic imports, string timers). */
  unsupportedScripts: number
  /** Requests whose host is a variable no input defines, so scheme and host checks could not run. */
  unresolvedHosts: number
  /** Controls a policy declares as handled elsewhere. They are not verified from the export. */
  declaredContext?: string[]
}

/** Protocols whose requests are checked as plain HTTP at best: their frames, streams and message bodies are not understood. */
const PARTLY_SUPPORTED = new Set(['grpc', 'websocket', 'mcp', 'sse'])

const DYNAMIC_SCRIPT =
  /\b(?:eval|Function|setTimeout|setInterval)\s*\(\s*(?!function\b|\(|[A-Za-z_$][\w$]*\s*=>)|\bimport\s*\(|\brequire\s*\(\s*[^'")\s]/

const HOST_VARIABLE = /^\s*\{\{\s*([^{}\s]+)\s*\}\}/

export function analysisLimits(parsed: ParsedCollection): AnalysisLimits {
  const unsupportedProtocols: Record<string, number> = {}
  for (const request of parsed.requests)
    if (PARTLY_SUPPORTED.has(request.protocol)) unsupportedProtocols[request.protocol] = (unsupportedProtocols[request.protocol] ?? 0) + 1

  const scripts = [
    ...(parsed.scripts ?? []).filter((script) => !script.disabled).map((script) => script.source),
    ...parsed.requests.flatMap((request) => [request.scripts?.prerequest, request.scripts?.test]),
  ]
  const unsupportedScripts = scripts.filter((source) => typeof source === 'string' && DYNAMIC_SCRIPT.test(source)).length

  const defined = new Set(parsed.definedVariables)
  let unresolvedHosts = 0
  for (const request of parsed.requests) {
    const name = request.url.match(HOST_VARIABLE)?.[1]
    if (name && !name.startsWith('$') && !defined.has(name)) unresolvedHosts += 1
  }
  const declaredContext = (parsed.identity?.declared ?? []).map((note) => note.text)
  return {
    warnings: [...(parsed.parseWarnings ?? [])],
    unsupportedProtocols,
    unsupportedScripts,
    unresolvedHosts,
    ...(declaredContext.length ? { declaredContext } : {}),
  }
}

/** Gap sentences for the coverage summary. */
export function limitGaps(limits: AnalysisLimits): string[] {
  const gaps: string[] = []
  for (const warning of limits.warnings.slice(0, 3)) gaps.push(`parser warning: ${warning}`)
  if (limits.warnings.length > 3) gaps.push(`${limits.warnings.length - 3} more parser warning(s)`)
  for (const [protocol, count] of Object.entries(limits.unsupportedProtocols).sort())
    gaps.push(`${count} ${protocol} request(s) are only checked as plain HTTP; their messages are not analyzed`)
  if (limits.unsupportedScripts)
    gaps.push(`${limits.unsupportedScripts} script(s) use dynamic constructs that static analysis cannot follow`)
  if (limits.unresolvedHosts)
    gaps.push(`${limits.unresolvedHosts} request(s) use a host variable that no input defines, so scheme and host checks could not run`)
  for (const note of limits.declaredContext ?? []) gaps.push(`declared context: ${note}`)
  return gaps
}
