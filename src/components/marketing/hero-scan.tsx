import { useState } from 'react'
import { CheckCircle, FolderOpen, WarningCircle } from '@phosphor-icons/react'
import { LogoMark } from '@/components/brand/logo'
import { MethodBadge } from '@/components/MethodBadge'
import { cn } from '@/lib/utils'

/** Made-up example data: the illustration never reads a real collection. One example is picked at each page load. */
const EXAMPLES = [
  {
    name: 'Accounts collection',
    score: 46,
    rows: [
      { method: 'POST', path: '/auth/login', finding: 'Hardcoded password', tone: 'critical' },
      { method: 'GET', path: '/users', finding: null, tone: 'ok' },
      { method: 'DELETE', path: '/users/:id', finding: 'No authentication', tone: 'warning' },
      { method: 'GET', path: '/reports?api_key=...', finding: 'Secret in query', tone: 'critical' },
      { method: 'GET', path: '/products', finding: null, tone: 'ok' },
    ],
  },
  {
    name: 'Payments collection',
    score: 38,
    rows: [
      { method: 'POST', path: '/oauth/token', finding: 'Client secret in body', tone: 'critical' },
      { method: 'GET', path: '/invoices', finding: null, tone: 'ok' },
      { method: 'POST', path: '/payments', finding: 'No authentication', tone: 'warning' },
      { method: 'POST', path: '/webhooks', finding: 'Hardcoded token', tone: 'critical' },
      { method: 'PATCH', path: '/customers/:id', finding: 'No description', tone: 'warning' },
    ],
  },
  {
    name: 'Store collection',
    score: 72,
    rows: [
      { method: 'GET', path: '/products', finding: null, tone: 'ok' },
      { method: 'POST', path: '/orders', finding: null, tone: 'ok' },
      { method: 'PUT', path: '/orders/:id', finding: 'No authentication', tone: 'warning' },
      { method: 'GET', path: '/admin/export', finding: 'API key in header', tone: 'critical' },
      { method: 'GET', path: '/health', finding: null, tone: 'ok' },
    ],
  },
] as const

const count = (total: number, noun: string) => `${total} ${noun}${total === 1 ? '' : 's'}`

const TONES = {
  critical: 'bg-destructive/10 text-destructive-text',
  warning: 'bg-[hsl(var(--warning)/0.14)] text-[hsl(var(--warning-text))]',
} as const

const RADIUS = 42
const CIRCUMFERENCE = 2 * Math.PI * RADIUS

/* Timing of the single pass, in milliseconds. SWEEP_MS matches --animate-scan. */
const START_MS = 600
const SWEEP_MS = 2000
const DONE_MS = START_MS + SWEEP_MS

/** When the line reaches the middle of a row: 8px of list padding, then 44px rows in a 236px list. */
const reachedAt = (index: number) => Math.round(START_MS + (SWEEP_MS * (30 + 44 * index)) / 236)

/** A collection being checked: the requests start greyed, one scan line reveals each finding, then the score counts up. */
export function HeroScan() {
  const [{ name, score, rows }] = useState(() => EXAMPLES[Math.floor(Math.random() * EXAMPLES.length)])
  const critical = rows.filter((row) => row.tone === 'critical').length
  const warnings = rows.filter((row) => row.tone === 'warning').length

  return (
    <figure className="@container w-full max-w-3xl text-left">
      <div
        role="img"
        aria-label={`Example result: ${count(rows.length, 'request')} checked, ${count(critical, 'critical finding')}, ${count(warnings, 'warning')}, score ${score} out of 100.`}
        className="overflow-hidden rounded-2xl bg-card shadow-xl"
      >
        <div aria-hidden="true">
          <div className="flex items-center gap-2 bg-muted px-4 py-3">
            <FolderOpen className="h-4 w-4 text-muted-foreground" weight="fill" />
            <span className="text-xs font-medium">{name}</span>
            <span className="ml-auto flex items-center gap-1.5 text-xs text-muted-foreground">
              <LogoMark className="h-4 w-4" />
              PostScope
            </span>
          </div>

          <div className="grid @xl:grid-cols-[1fr_auto]">
            <ul className="relative overflow-hidden py-2">
              <li
                className="pointer-events-none absolute inset-x-0 top-0 h-full opacity-0 motion-safe:animate-scan"
                style={{ animationDelay: `${START_MS}ms` }}
              >
                <div className="h-10 border-b-2 border-foreground/40 bg-linear-to-b from-transparent to-foreground/10" />
              </li>
              {rows.map((row, index) => (
                <li
                  key={`${row.method} ${row.path}`}
                  className="flex h-11 items-center gap-3 px-4 motion-safe:animate-row-reveal"
                  style={{ animationDelay: `${reachedAt(index)}ms` }}
                >
                  <span className="flex w-16 shrink-0">
                    <MethodBadge method={row.method} />
                  </span>
                  <span className="min-w-0 truncate text-sm">{row.path}</span>
                  <span
                    className={cn(
                      'ml-auto flex shrink-0 items-center gap-1 rounded-full px-2.5 py-1 text-xs font-medium motion-safe:animate-fade-in-scale',
                      row.tone === 'ok' ? 'text-[hsl(var(--success-text))]' : TONES[row.tone]
                    )}
                    style={{ animationDelay: `${reachedAt(index)}ms`, animationFillMode: 'both' }}
                  >
                    {row.tone === 'ok' ? (
                      <CheckCircle className="h-4 w-4" weight="fill" />
                    ) : (
                      <WarningCircle className="h-4 w-4" weight="fill" />
                    )}
                    <span className={cn(row.tone !== 'ok' && '@max-md:sr-only')}>{row.finding}</span>
                  </span>
                </li>
              ))}
            </ul>

            <div className="flex items-center justify-center gap-4 bg-muted/60 px-8 py-4 @xl:flex-col @xl:gap-2 @xl:py-5">
              <div className="relative h-20 w-20 @xl:h-28 @xl:w-28">
                <svg viewBox="0 0 100 100" className="h-full w-full -rotate-90">
                  <circle cx="50" cy="50" r={RADIUS} fill="none" strokeWidth="9" className="stroke-secondary" />
                  <circle
                    cx="50"
                    cy="50"
                    r={RADIUS}
                    fill="none"
                    strokeWidth="9"
                    strokeLinecap="round"
                    className="stroke-[hsl(var(--warning))] motion-safe:animate-gauge-fill"
                    style={
                      {
                        animationDelay: `${DONE_MS}ms`,
                        strokeDasharray: CIRCUMFERENCE,
                        strokeDashoffset: CIRCUMFERENCE * (1 - score / 100),
                        '--circumference': CIRCUMFERENCE,
                        '--offset': CIRCUMFERENCE * (1 - score / 100),
                      } as React.CSSProperties
                    }
                  />
                </svg>
                <span className="absolute inset-0 flex items-center justify-center text-3xl font-semibold tabular-nums tracking-tight">
                  <span
                    className="[counter-reset:score_var(--score)] after:content-[counter(score)] motion-safe:animate-score-count"
                    style={{ '--score': score, animationDelay: `${DONE_MS}ms` } as React.CSSProperties}
                  />
                </span>
                {/* Stands in for the score until the pass is over. */}
                <span
                  className="absolute inset-0 flex items-center justify-center text-3xl font-semibold text-muted-foreground opacity-0 motion-safe:animate-fade-out motion-safe:opacity-100"
                  style={{ animationDelay: `${DONE_MS}ms` }}
                >
                  -
                </span>
              </div>
              <span className="text-xs text-muted-foreground">Health score</span>
            </div>
          </div>
        </div>
      </div>
    </figure>
  )
}
