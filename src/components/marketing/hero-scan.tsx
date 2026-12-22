import { CheckCircle, FolderOpen, Stethoscope, WarningCircle } from '@phosphor-icons/react'
import { MethodBadge } from '@/components/MethodBadge'
import { cn } from '@/lib/utils'

/** Made-up example data: the illustration never reads a real collection. */
const ROWS = [
  { method: 'POST', path: '/auth/login', finding: 'Hardcoded password', tone: 'critical' },
  { method: 'GET', path: '/users', finding: null, tone: 'ok' },
  { method: 'DELETE', path: '/users/:id', finding: 'No authentication', tone: 'warning' },
  { method: 'GET', path: '/reports?api_key=...', finding: 'Secret in query', tone: 'critical' },
  { method: 'GET', path: '/products', finding: null, tone: 'ok' },
] as const

const TONES = {
  critical: 'bg-destructive/10 text-destructive-text',
  warning: 'bg-[hsl(var(--warning)/0.14)] text-[hsl(var(--warning-text))]',
} as const

const SCORE = 46
const RADIUS = 42
const CIRCUMFERENCE = 2 * Math.PI * RADIUS

/** A collection being checked: a scan line passes over the requests, findings appear and the score settles. */
export function HeroScan() {
  return (
    <figure className="w-full max-w-3xl text-left">
      <div
        role="img"
        aria-label={`Example result: five requests checked, two critical findings, one warning, score ${SCORE} out of 100.`}
        className="overflow-hidden rounded-2xl border border-border bg-card shadow-xl"
      >
        <div aria-hidden="true">
          <div className="flex items-center gap-2 border-b border-border px-4 py-3">
            <FolderOpen className="h-4 w-4 text-muted-foreground" weight="fill" />
            <span className="text-xs font-medium">Example collection</span>
            <span className="ml-auto flex items-center gap-1.5 text-xs text-muted-foreground">
              <Stethoscope className="h-4 w-4" weight="fill" />
              PostScope
            </span>
          </div>

          <div className="grid sm:grid-cols-[1fr_auto]">
            <ul className="relative overflow-hidden py-2">
              <li className="pointer-events-none absolute inset-x-0 top-0 h-full opacity-0 motion-safe:animate-scan">
                <div className="h-10 border-b-2 border-foreground/40 bg-linear-to-b from-transparent to-foreground/10" />
              </li>
              {ROWS.map((row, index) => (
                <li key={`${row.method} ${row.path}`} className="flex h-11 items-center gap-3 px-4">
                  <span className="flex w-16 shrink-0">
                    <MethodBadge method={row.method} />
                  </span>
                  <span className="min-w-0 truncate text-sm">{row.path}</span>
                  <span
                    className={cn(
                      'ml-auto flex shrink-0 items-center gap-1 rounded-full px-2.5 py-1 text-xs font-medium motion-safe:animate-fade-in-scale',
                      row.tone === 'ok' ? 'text-[hsl(var(--success-text))]' : TONES[row.tone]
                    )}
                    style={{ animationDelay: `${400 + index * 420}ms`, animationFillMode: 'both' }}
                  >
                    {row.tone === 'ok' ? (
                      <CheckCircle className="h-4 w-4" weight="fill" />
                    ) : (
                      <WarningCircle className="h-4 w-4" weight="fill" />
                    )}
                    <span className={cn(row.tone !== 'ok' && 'max-sm:sr-only')}>{row.finding}</span>
                  </span>
                </li>
              ))}
            </ul>

            <div className="flex flex-col items-center justify-center gap-2 border-t border-border px-8 py-5 sm:border-l sm:border-t-0">
              <div className="relative h-28 w-28">
                <svg viewBox="0 0 100 100" className="h-full w-full -rotate-90">
                  <circle cx="50" cy="50" r={RADIUS} fill="none" strokeWidth="9" className="stroke-muted" />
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
                        strokeDasharray: CIRCUMFERENCE,
                        strokeDashoffset: CIRCUMFERENCE * (1 - SCORE / 100),
                        '--circumference': CIRCUMFERENCE,
                        '--offset': CIRCUMFERENCE * (1 - SCORE / 100),
                      } as React.CSSProperties
                    }
                  />
                </svg>
                <span className="absolute inset-0 flex items-center justify-center text-3xl font-semibold tabular-nums tracking-tight">
                  {SCORE}
                </span>
              </div>
              <span className="text-xs text-muted-foreground">Health score</span>
            </div>
          </div>
        </div>
      </div>
      <figcaption className="mt-3 text-center text-xs text-muted-foreground">An illustration with made-up requests.</figcaption>
    </figure>
  )
}
