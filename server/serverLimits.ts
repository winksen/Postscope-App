import http, { type IncomingMessage, type ServerResponse } from 'node:http'

/** Bounds for slow or abusive clients (slow headers and bodies, giant headers). */
export const SERVER_LIMITS = {
  headersTimeout: 20_000,
  requestTimeout: 120_000,
  keepAliveTimeout: 5_000,
  maxHeadersCount: 100,
  /** How often the two timeouts are enforced; Node's default of 30 seconds would let a slow client stay far longer. */
  connectionsCheckingInterval: 5_000,
}

export function createLimitedServer(
  handle: (req: IncomingMessage, res: ServerResponse) => unknown,
  limits: typeof SERVER_LIMITS = SERVER_LIMITS
): http.Server {
  const server = http.createServer({ connectionsCheckingInterval: limits.connectionsCheckingInterval }, (req, res) => {
    void handle(req, res)
  })
  server.headersTimeout = limits.headersTimeout
  server.requestTimeout = limits.requestTimeout
  server.keepAliveTimeout = limits.keepAliveTimeout
  server.maxHeadersCount = limits.maxHeadersCount
  server.on('clientError', (_error, socket) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
    else socket.destroy()
  })
  return server
}
