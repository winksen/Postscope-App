import type { IncomingMessage, ServerResponse } from 'node:http'
import { handleConfigApi, handleHealthApi, handleIdentityApi, handleLibraryApi } from './apiHandlers'
import { handleProjectApi } from './projectApi'
import { INGEST_PREFIX, handleIngestApi } from './ingestApi'
import { parseRequestUrl, sendJson } from './http'
import { applySecurityHeaders, checkBasicAuth, checkRateLimit, getClientIp, newRequestId, sendAuthChallenge } from './security'
import { resolveActor, setRequestActor, setRequestSession } from './identity'
import { handleOidcRoutes, hasValidCsrf, isOidcConfigured, resolveOidcActor } from './oidc'
import { serveStatic } from './staticFiles'
import { isAccessLogEnabled } from './runtimeConfig'
import { isUploadAllowed } from './loggingConfig'
import { errorFields, log } from './logger'
import { handleMetricsApi, recordRequest } from './metrics'

export interface PipelineOptions {
  /** `production` serves the built SPA with a strict CSP; `dev` hands non-API requests to Vite. */
  mode: 'production' | 'dev'
  distDir?: string
}

type Next = () => void

/**
 * One request pipeline for the production server and the Vite dev/preview servers:
 * security headers → health → optional Basic auth → rate limits → API → static files.
 */
export function createRequestHandler(options: PipelineOptions) {
  return async function handle(req: IncomingMessage, res: ServerResponse, next?: Next): Promise<void> {
    const started = Date.now()
    const url = parseRequestUrl(req)
    const isApi = !!url && (url.pathname === '/api' || url.pathname.startsWith('/api/'))

    if (isApi) res.setHeader('X-Request-Id', newRequestId())
    if (options.mode === 'production' || isApi) applySecurityHeaders(res, { csp: options.mode === 'production' })

    res.once('finish', () => recordRequest(url?.pathname ?? '', res.statusCode, (Date.now() - started) / 1000))

    // Without an access log, a refused change still leaves the reference the person was given.
    if (isApi && !isAccessLogEnabled() && req.method !== 'GET' && req.method !== 'HEAD') {
      res.once('finish', () => {
        if (res.statusCode >= 400)
          log.info('request refused', {
            requestId: res.getHeader('X-Request-Id'),
            method: req.method,
            path: url?.pathname,
            status: res.statusCode,
          })
      })
    }

    if (isAccessLogEnabled()) {
      res.once('finish', () => {
        log.info('request', {
          requestId: res.getHeader('X-Request-Id'),
          method: req.method,
          path: url?.pathname ?? '?',
          status: res.statusCode,
          ms: Date.now() - started,
          ip: getClientIp(req),
        })
      })
    }

    try {
      if (!url) {
        res.statusCode = 400
        res.end('Bad request')
        return
      }

      if (await handleHealthApi(req, res, url)) return

      // Its own token, for a scraper that is not a person.
      if (await handleMetricsApi(req, res, url)) return

      if (await handleOidcRoutes(req, res, url)) return

      // CI service tokens: their own authentication, before and instead of the identity of a person.
      if (isApi && url.pathname.startsWith(INGEST_PREFIX)) {
        if (await handleIngestApi(req, res, url)) return
      }

      const auth = checkBasicAuth(req)
      if (auth === 'challenge' || auth === 'locked' || auth === 'backoff') {
        sendAuthChallenge(res, auth !== 'challenge', auth === 'backoff' ? 60 : 900)
        return
      }

      if (isApi && isOidcConfigured()) {
        const resolution = resolveOidcActor(req)
        if (resolution.status === 'missing' || resolution.status === 'refresh') {
          sendJson(res, 401, {
            error: resolution.status === 'refresh' ? 'Your access must be refreshed. Sign in again.' : 'Authentication required.',
            loginUrl: '/auth/login',
            ...(resolution.status === 'refresh' ? { reason: 'refresh' } : {}),
          })
          return
        }
        setRequestActor(req, resolution.actor)
        const changes = req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS'
        if (changes && !hasValidCsrf(req, resolution.session)) {
          sendJson(res, 403, { error: 'Missing or invalid CSRF token.' })
          return
        }
        setRequestSession(req, resolution.session)
      } else if (isApi && isUploadAllowed()) {
        // Team storage with proxy identity: a request without a verified actor never reaches the library.
        const actor = resolveActor(req)
        if (actor.status === 'ok') setRequestActor(req, actor.actor)
        if (actor.status === 'untrusted') {
          sendJson(res, 403, { error: 'Requests must come through the configured identity proxy.' })
          return
        }
        if (actor.status === 'missing' || actor.status === 'malformed') {
          sendJson(res, 401, { error: 'Authentication required.' })
          return
        }
      }

      if (isApi) {
        if (req.method === 'GET' || req.method === 'HEAD') {
          const retryAfter = checkRateLimit(req, 'read')
          if (retryAfter) {
            sendJson(res, 429, { error: 'Too many requests. Slow down and try again.' }, { 'Retry-After': String(retryAfter) })
            return
          }
        }
        if (await handleConfigApi(req, res, url)) return
        if (await handleIdentityApi(req, res, url)) return
        if (await handleProjectApi(req, res, url)) return
        if (await handleLibraryApi(req, res, url)) return
        sendJson(res, 404, { error: 'Not found' })
        return
      }

      if (options.mode === 'dev' || !options.distDir) {
        next?.()
        return
      }
      serveStatic(req, res, options.distDir, url.pathname)
    } catch (error) {
      log.error('Request failed', { requestId: res.getHeader('X-Request-Id'), path: url?.pathname, ...errorFields(error) })
      if (!res.headersSent) {
        if (isApi) sendJson(res, 500, { error: 'Unexpected server error.' })
        else {
          res.statusCode = 500
          res.end('Internal server error')
        }
      } else {
        res.destroy()
      }
    }
  }
}
