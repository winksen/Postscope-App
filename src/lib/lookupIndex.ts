import type { Finding } from './auditor'
import type { ParsedRequest } from './parser'

/**
 * Shared lookup tables for review screens and repair. Each is built once per array and kept only as long as the array
 * itself (a `WeakMap`), so nothing grows beyond the results that are loaded. Arrays are treated as immutable, which
 * parse and audit results are.
 */
const requestsById = new WeakMap<readonly ParsedRequest[], Map<string, ParsedRequest>>()
const findingsByRequest = new WeakMap<readonly Finding[], Map<string, Finding[]>>()
const affectedSets = new WeakMap<Finding, Set<string>>()

export function requestIndex(requests: readonly ParsedRequest[]): Map<string, ParsedRequest> {
  let index = requestsById.get(requests)
  if (!index) {
    index = new Map()
    // The first request with an id wins, as `Array.find` did.
    for (const request of requests) if (!index.has(request.id)) index.set(request.id, request)
    requestsById.set(requests, index)
  }
  return index
}

/** Findings that list each request, in the order of the findings list. */
export function findingIndex(findings: readonly Finding[]): Map<string, Finding[]> {
  let index = findingsByRequest.get(findings)
  if (!index) {
    index = new Map()
    for (const finding of findings)
      for (const id of new Set(finding.affected)) {
        const list = index.get(id)
        if (list) list.push(finding)
        else index.set(id, [finding])
      }
    findingsByRequest.set(findings, index)
  }
  return index
}

export function affects(finding: Finding, requestId: string): boolean {
  let set = affectedSets.get(finding)
  if (!set) {
    set = new Set(finding.affected)
    affectedSets.set(finding, set)
  }
  return set.has(requestId)
}
