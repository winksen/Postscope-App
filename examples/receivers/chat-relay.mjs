// A receiver that verifies a PostScope webhook and relays it to Slack or Microsoft Teams. It has no dependencies, runs on
// Node 20 or later, and is meant to be run by you, next to the chat tool, not by PostScope. See docs/NOTIFICATION_RECEIVERS.md.
//
//   POSTSCOPE_SECRETS="k1:<secret>,k0:<older secret>"   the key ids and secrets from WEBHOOK_SECRETS for this destination
//   SLACK_WEBHOOK_URL=...  and/or  TEAMS_WEBHOOK_URL=...   the incoming webhook (Slack) or workflow (Teams) address
//   PUBLIC_POSTSCOPE_URL=https://postscope.example.com     optional, makes the link in the message clickable
import { createHmac, timingSafeEqual } from 'node:crypto'
import http from 'node:http'

const TOLERANCE_SECONDS = 300

export function verify(header, body, secrets, nowSeconds) {
  if (!header) return { ok: false, reason: 'missing' }
  const fields = new Map(header.split(',').map((part) => part.trim().split('=', 2)))
  const t = Number(fields.get('t'))
  const given = fields.get('v1')
  const secret = secrets.find((item) => item.keyId === fields.get('k'))
  if (!Number.isInteger(t) || !given || !/^[0-9a-f]{64}$/.test(given)) return { ok: false, reason: 'malformed' }
  if (!secret) return { ok: false, reason: 'unknown-key' }
  if (Math.abs(nowSeconds - t) > TOLERANCE_SECONDS) return { ok: false, reason: 'stale' }
  const expected = createHmac('sha256', secret.secret).update(`${t}.${body}`, 'utf8').digest()
  return timingSafeEqual(expected, Buffer.from(given, 'hex')) ? { ok: true } : { ok: false, reason: 'mismatch' }
}

/** One line that says what changed and where to look. The event holds no values, so the message holds none. */
export function describe(event, baseUrl = '') {
  const what =
    {
      'finding.opened': 'A finding was opened',
      'finding.status_changed': `A finding moved from ${event.change?.from ?? '?'} to ${event.change?.to ?? '?'}`,
      'finding.resolved': 'A finding was resolved',
      'review.requested': 'A review was requested',
      'review.decided': `A review was decided: ${event.change?.to ?? '?'}`,
      'integration.test': 'Connection test',
    }[event.type] ?? event.type
  const rule = event.subject?.ruleId ? ` (${event.subject.ruleId}${event.subject.severity ? `, ${event.subject.severity}` : ''})` : ''
  const link = event.link ? ` ${baseUrl.replace(/\/$/, '')}${event.link}` : ''
  return `[PostScope] ${what}${rule} in ${event.projectId}.${link}`
}

export const slackBody = (text) => ({ text })
export const teamsBody = (text) => ({
  type: 'message',
  attachments: [
    {
      contentType: 'application/vnd.microsoft.card.adaptive',
      content: { type: 'AdaptiveCard', version: '1.4', body: [{ type: 'TextBlock', text, wrap: true }] },
    },
  ],
})

/** Remembers event ids for twice the tolerance so a replay inside the window is ignored. A retry of the same event is answered 200 and not relayed twice. */
export function createSeen(windowSeconds = TOLERANCE_SECONDS * 2) {
  const seen = new Map()
  return (id, nowSeconds) => {
    for (const [key, at] of seen) if (nowSeconds - at > windowSeconds) seen.delete(key)
    if (seen.has(id)) return false
    seen.set(id, nowSeconds)
    return true
  }
}

/**
 * Returns the status to answer PostScope with. 401 for a bad signature (permanent, not retried), 200 for a delivery that was
 * relayed or was a repeat, 502 when the chat tool failed (PostScope retries later).
 */
export async function handle({ headers, body, secrets, now = Date.now(), fetchImpl = fetch, slackUrl, teamsUrl, baseUrl = '', seen }) {
  const nowSeconds = Math.floor(now / 1000)
  const checked = verify(headers['x-postscope-signature'], body, secrets, nowSeconds)
  if (!checked.ok) return { status: 401, reason: checked.reason }
  let event
  try {
    event = JSON.parse(body)
  } catch {
    return { status: 400, reason: 'not json' }
  }
  if (event.type === 'integration.test') return { status: 200, reason: 'test received' }
  if (!seen(event.eventId, nowSeconds)) return { status: 200, reason: 'repeat' }
  const text = describe(event, baseUrl)
  try {
    for (const [url, make] of [
      [slackUrl, slackBody],
      [teamsUrl, teamsBody],
    ]) {
      if (!url) continue
      const response = await fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(make(text)),
        redirect: 'manual',
      })
      if (!response.ok) throw new Error(`chat answered ${response.status}`)
    }
  } catch {
    return { status: 502, reason: 'chat tool failed' }
  }
  return { status: 200, reason: 'relayed' }
}

if (process.argv[1]?.endsWith('chat-relay.mjs')) {
  const secrets = (process.env.POSTSCOPE_SECRETS ?? '')
    .split(',')
    .filter(Boolean)
    .map((entry) => ({ keyId: entry.split(':')[0], secret: entry.split(':').slice(1).join(':') }))
  const seen = createSeen()
  http
    .createServer((req, res) => {
      const chunks = []
      let size = 0
      req.on('data', (chunk) => {
        size += chunk.length
        if (size <= 8192) chunks.push(chunk)
      })
      req.on('end', async () => {
        if (req.method !== 'POST' || size > 8192) return res.writeHead(size > 8192 ? 413 : 405).end()
        const result = await handle({
          headers: req.headers,
          body: Buffer.concat(chunks).toString('utf8'),
          secrets,
          slackUrl: process.env.SLACK_WEBHOOK_URL,
          teamsUrl: process.env.TEAMS_WEBHOOK_URL,
          baseUrl: process.env.PUBLIC_POSTSCOPE_URL ?? '',
          seen,
        })
        res.writeHead(result.status).end()
      })
    })
    .listen(Number(process.env.PORT ?? 8788))
}
