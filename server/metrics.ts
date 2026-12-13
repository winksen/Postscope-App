/**
 * Opt-in operational metrics in the Prometheus text format. Off unless `METRICS_TOKEN` is set. Every label comes from a
 * fixed list in this file, so the number of series does not grow with projects, people or collections, and no name,
 * URL or identifier can reach the output.
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { openIncidents } from './deliveryHealth'
import { sendJson } from './http'
import { metadataDatabase } from './projectStore'
import { freeBytes, readiness } from './readiness'
import { env, getDataDir } from './runtimeConfig'
import { checkRateLimit, safeEqual } from './security'

export type RouteGroup = 'health' | 'auth' | 'ingest' | 'projects' | 'library' | 'identity' | 'config' | 'metrics' | 'api_other' | 'static'
const BUCKETS = [0.05, 0.25, 1, 5]
export type Job = 'maintenance' | 'delivery'
const QUEUE_STATES = ['pending', 'delivering', 'delivered', 'dead'] as const
const MAX_WALKED_FILES = 20_000
export const MIN_METRICS_TOKEN = 16

const requests = new Map<string, number>()
const durations = new Map<RouteGroup, { buckets: number[]; sum: number; count: number }>()
const jobs = new Map<string, number>()

export function routeGroup(pathname: string): RouteGroup {
  if (pathname === '/api/health' || pathname === '/api/ready') return 'health'
  if (pathname.startsWith('/auth/')) return 'auth'
  if (pathname.startsWith('/api/ingest/')) return 'ingest'
  if (pathname === '/api/projects' || pathname === '/api/portfolio' || pathname.startsWith('/api/projects/')) return 'projects'
  if (pathname === '/api/collections' || pathname.startsWith('/api/collections/')) return 'library'
  if (pathname === '/api/me' || pathname === '/api/bootstrap') return 'identity'
  if (pathname === '/api/config') return 'config'
  if (pathname === '/api/metrics') return 'metrics'
  return pathname === '/api' || pathname.startsWith('/api/') ? 'api_other' : 'static'
}

export function recordRequest(pathname: string, status: number, seconds: number): void {
  const group = routeGroup(pathname)
  const statusClass = `${Math.min(Math.max(Math.floor(status / 100), 1), 5)}xx`
  const key = `route="${group}",status="${statusClass}"`
  requests.set(key, (requests.get(key) ?? 0) + 1)
  const entry = durations.get(group) ?? { buckets: BUCKETS.map(() => 0), sum: 0, count: 0 }
  BUCKETS.forEach((bound, index) => {
    if (seconds <= bound) entry.buckets[index] += 1
  })
  entry.sum += seconds
  entry.count += 1
  durations.set(group, entry)
}

export function recordJob(job: Job, outcome: 'ok' | 'failed'): void {
  const key = `job="${job}",outcome="${outcome}"`
  jobs.set(key, (jobs.get(key) ?? 0) + 1)
}

export function resetMetrics(): void {
  requests.clear()
  durations.clear()
  jobs.clear()
}

/** Bytes under the data folder, stopping after a fixed number of files so a scrape stays cheap. */
async function dataBytes(): Promise<{ bytes: number; truncated: boolean }> {
  let bytes = 0
  let files = 0
  const folders = [getDataDir()]
  while (folders.length) {
    const folder = folders.pop() as string
    for (const entry of await fs.readdir(folder, { withFileTypes: true }).catch(() => [])) {
      const target = path.join(folder, entry.name)
      if (entry.isDirectory()) folders.push(target)
      else if (entry.isFile()) {
        if (files >= MAX_WALKED_FILES) return { bytes, truncated: true }
        files += 1
        bytes += (await fs.stat(target).catch(() => null))?.size ?? 0
      }
    }
  }
  return { bytes, truncated: false }
}

/** Events per delivery state across all projects and how long the oldest due one has waited, or null without a database. */
async function queueDepth(): Promise<{ states: Map<string, number>; overdueSeconds: number } | null> {
  const exists = await fs.access(path.join(getDataDir(), 'team', 'postscope.db')).then(
    () => true,
    () => false
  )
  if (!exists) return null
  const rows = metadataDatabase().transaction((tx) =>
    tx.all<{ state: string; n: number }>('SELECT state, COUNT(*) AS n FROM outbox GROUP BY state')
  )
  const due = metadataDatabase().transaction((tx) =>
    tx.all<{ at: number | null }>("SELECT MIN(next_attempt_at) AS at FROM outbox WHERE state = 'pending'")
  )[0]?.at
  const overdueSeconds = due === null || due === undefined ? 0 : Math.max(0, Math.round((Date.now() - due) / 1000))
  return { states: new Map(rows.map((row) => [row.state, row.n])), overdueSeconds }
}

export async function renderMetrics(): Promise<string> {
  const lines: string[] = []
  const metric = (name: string, type: string, samples: string[]) => lines.push(`# TYPE ${name} ${type}`, ...samples)

  metric(
    'postscope_requests_total',
    'counter',
    [...requests].map(([labels, value]) => `postscope_requests_total{${labels}} ${value}`)
  )
  const histogram: string[] = []
  for (const [group, entry] of durations) {
    const name = 'postscope_request_duration_seconds'
    BUCKETS.forEach((bound, index) => histogram.push(`${name}_bucket{route="${group}",le="${bound}"} ${entry.buckets[index]}`))
    histogram.push(`${name}_bucket{route="${group}",le="+Inf"} ${entry.count}`)
    histogram.push(`${name}_sum{route="${group}"} ${entry.sum.toFixed(3)}`, `${name}_count{route="${group}"} ${entry.count}`)
  }
  metric('postscope_request_duration_seconds', 'histogram', histogram)
  metric(
    'postscope_jobs_total',
    'counter',
    [...jobs].map(([labels, value]) => `postscope_jobs_total{${labels}} ${value}`)
  )
  const queue = await queueDepth().catch(() => null)
  if (queue) {
    metric(
      'postscope_delivery_queue',
      'gauge',
      QUEUE_STATES.map((state) => `postscope_delivery_queue{state="${state}"} ${queue.states.get(state) ?? 0}`)
    )
    metric('postscope_delivery_overdue_seconds', 'gauge', [`postscope_delivery_overdue_seconds ${queue.overdueSeconds}`])
    metric('postscope_delivery_incidents', 'gauge', [`postscope_delivery_incidents ${openIncidents()}`])
  }
  // The same checks as /api/ready, so one scrape says which one is failing.
  const { checks } = await readiness()
  metric(
    'postscope_check_ok',
    'gauge',
    Object.entries(checks)
      .filter(([, result]) => result.status !== 'skipped')
      .map(([name, result]) => `postscope_check_ok{check="${name}"} ${result.status === 'ok' ? 1 : 0}`)
  )
  const stored = await dataBytes()
  metric('postscope_data_bytes', 'gauge', [`postscope_data_bytes ${stored.bytes}`])
  metric('postscope_data_bytes_truncated', 'gauge', [`postscope_data_bytes_truncated ${stored.truncated ? 1 : 0}`])
  const free = await freeBytes()
  if (free !== null) metric('postscope_volume_free_bytes', 'gauge', [`postscope_volume_free_bytes ${free}`])
  return `${lines.join('\n')}\n`
}

/** `GET /api/metrics` with `Authorization: Bearer <METRICS_TOKEN>`; absent (404) unless a long enough token is set. */
export async function handleMetricsApi(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
  if (url.pathname !== '/api/metrics') return false
  const token = env('METRICS_TOKEN')
  if (!token || token.length < MIN_METRICS_TOKEN) sendJson(res, 404, { error: 'Not found' })
  else if (checkRateLimit(req, 'read')) sendJson(res, 429, { error: 'Too many requests. Slow down and try again.' })
  else if (req.method !== 'GET') sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'GET' })
  else if (!safeEqual(req.headers.authorization ?? '', `Bearer ${token}`)) sendJson(res, 401, { error: 'Authentication required.' })
  else {
    res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8', 'Cache-Control': 'no-store' })
    res.end(await renderMetrics())
  }
  return true
}
