import { cn } from '@/lib/utils'

/*
 * The PostScope mark: a stethoscope drawn as one request route. Two inward-turned ends meet in a single line that
 * finishes in a scope. All strokes share one weight, and the scope stands one stroke clear of the arms.
 * `public/favicon.svg` repeats this geometry with a heavier stroke.
 */
const ARM_LEFT = 'M20 16H14V34a14 14 0 0 0 14 14'
const ARM_RIGHT = 'M36 16H42V34a14 14 0 0 1-14 14'
/** Where both arms continue: down, round and up into the scope. */
const TAIL = 'V60a21 21 0 0 0 42 0V52'
/** The scope as a path, so it can be drawn from the point where the line reaches it. */
const SCOPE = 'M70 52a12 12 0 1 1 .01 0'

const STROKE = {
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 8,
  strokeLinecap: 'round',
  strokeLinejoin: 'round',
} as const

function Route() {
  return (
    <g {...STROKE}>
      <path d={`${ARM_LEFT}${TAIL}`} />
      <path d={ARM_RIGHT} />
      <circle cx="70" cy="40" r="12" />
    </g>
  )
}

function Frame({ className, children }: { className?: string; children: React.ReactNode }) {
  return (
    <svg viewBox="8 8.5 80 80" className={cn('shrink-0 overflow-visible', className)} aria-hidden="true">
      {children}
    </svg>
  )
}

export function LogoMark({ className }: { className?: string }) {
  return (
    <Frame className={className}>
      <Route />
    </Frame>
  )
}

/**
 * The mark as a loader: two signals run down the arms, merge, draw the scope and light the whole mark.
 * With reduced motion it is the still mark.
 */
export function LogoLoader({ className }: { className?: string }) {
  return (
    <Frame className={className}>
      <g className="motion-safe:opacity-15">
        <Route />
      </g>
      <g className="motion-reduce:hidden" {...STROKE}>
        {[ARM_LEFT, ARM_RIGHT].map((arm) => (
          <path key={arm} d={`${arm}${TAIL}`} pathLength={1} strokeDasharray="0.22 2" className="animate-logo-signal" />
        ))}
        <path d={SCOPE} pathLength={1} strokeDasharray="1 1.2" className="animate-logo-scope" />
        <circle cx="70" cy="40" r="12" strokeWidth={3} className="origin-[70px_40px] opacity-0 animate-logo-ping" />
        <g className="opacity-0 animate-logo-lit">
          <Route />
        </g>
      </g>
    </Frame>
  )
}
