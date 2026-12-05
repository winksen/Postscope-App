import https from 'node:https'
import net from 'node:net'
import { isPrivateAddress } from '../src/lib/networkAddress'
import { resolveDestination, type Lookup } from './webhooks'

/**
 * Outbound HTTPS for connectors that talk to a host an operator named (a self-managed GitLab, for example). It follows the
 * same network policy as webhooks: https only, a host that was configured by the operator, a name that resolves only to
 * public addresses unless the operator listed it as internal, the connection made to the address that was checked (so the
 * name cannot change between the check and the connection), no redirects, a timeout and a size cap on the answer.
 */
export interface PinnedRequest {
  /** `https://host[:port]/path`. The host must be `host` below. */
  url: string
  method: 'GET' | 'POST' | 'PUT' | 'PATCH'
  headers: Record<string, string>
  body?: string
  timeoutMs?: number
  maxBytes?: number
}

export interface PinnedResponse {
  status: number
  headers: Record<string, string>
  text: string
}

export interface PinnedTarget {
  host: string
  /** True when the operator named this host as internal, so a private address is allowed. */
  internal: boolean
}

export type PinnedTransport = (
  request: PinnedRequest & { address: string; family: number; hostname: string; port: number; path: string }
) => Promise<PinnedResponse>

export class OutboundRefused extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'OutboundRefused'
  }
}

const realTransport: PinnedTransport = (request) =>
  new Promise((resolve, reject) => {
    const max = request.maxBytes ?? 2_000_000
    const req = https.request(
      {
        host: request.address,
        family: request.family,
        port: request.port,
        path: request.path,
        method: request.method,
        servername: net.isIP(request.hostname) ? undefined : request.hostname,
        headers: {
          ...request.headers,
          Host: request.hostname,
          ...(request.body !== undefined ? { 'Content-Length': String(Buffer.byteLength(request.body)) } : {}),
        },
        timeout: request.timeoutMs ?? 15_000,
        lookup: (_host, _options, callback) => callback(null, request.address, request.family),
      },
      (response) => {
        const chunks: Buffer[] = []
        let total = 0
        response.on('data', (chunk: Buffer) => {
          total += chunk.length
          if (total > max) {
            response.destroy(new Error('answer too large'))
            return
          }
          chunks.push(chunk)
        })
        response.on('end', () =>
          resolve({
            status: response.statusCode ?? 0,
            headers: Object.fromEntries(
              Object.entries(response.headers).map(([key, value]) => [key, Array.isArray(value) ? value.join(', ') : (value ?? '')])
            ),
            text: Buffer.concat(chunks).toString('utf8'),
          })
        )
        response.on('error', reject)
      }
    )
    req.on('timeout', () => req.destroy(new Error('timeout')))
    req.on('error', reject)
    req.end(request.body)
  })

/** Checks the target and the address, then sends to the address that was checked. Throws `OutboundRefused` when policy says no. */
export async function pinnedRequest(
  target: PinnedTarget,
  request: PinnedRequest,
  deps: { lookup?: Lookup; transport?: PinnedTransport } = {}
): Promise<PinnedResponse> {
  let url: URL
  try {
    url = new URL(request.url)
  } catch {
    throw new OutboundRefused('the address is not valid')
  }
  if (url.protocol !== 'https:') throw new OutboundRefused('only https is allowed')
  if (url.username || url.password) throw new OutboundRefused('the address must not contain credentials')
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (hostname !== target.host.toLowerCase()) throw new OutboundRefused('the request does not go to the configured host')
  if (net.isIP(hostname) !== 0 && !target.internal) throw new OutboundRefused('a host name is required, not an address')
  if (isPrivateAddress(hostname) && !target.internal) throw new OutboundRefused('private, loopback and metadata hosts are not allowed')
  const resolved = await resolveDestination(hostname, target.internal, deps.lookup)
  if (!resolved.ok) throw new OutboundRefused(resolved.reason)
  return (deps.transport ?? realTransport)({
    ...request,
    address: resolved.address,
    family: resolved.family,
    hostname,
    port: url.port ? Number(url.port) : 443,
    path: `${url.pathname}${url.search}`,
  })
}
