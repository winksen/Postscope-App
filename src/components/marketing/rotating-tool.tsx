import { useEffect, useState } from 'react'
import { Pause, Play } from '@phosphor-icons/react'
import { cn } from '@/lib/utils'

/** Only tools whose collections the web app opens. OpenAPI is something to compare against, so it is not listed. */
const TOOLS = [
  { name: 'Postman', className: 'text-orange-700 dark:text-orange-400' },
  { name: 'Bruno', className: 'text-yellow-700 dark:text-yellow-400' },
] as const

const INTERVAL_MS = 2800
const REDUCED_MOTION = '(prefers-reduced-motion: reduce)'

function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState(() => window.matchMedia(REDUCED_MOTION).matches)
  useEffect(() => {
    const query = window.matchMedia(REDUCED_MOTION)
    const update = () => setReduced(query.matches)
    query.addEventListener('change', update)
    return () => query.removeEventListener('change', update)
  }, [])
  return reduced
}

/** The hero title, with the tool name changing in place, and a button to stop it. */
export function RotatingToolTitle() {
  const reducedMotion = useReducedMotion()
  const [paused, setPaused] = useState(false)
  const [index, setIndex] = useState(0)

  useEffect(() => {
    if (paused || reducedMotion) return
    const timer = window.setInterval(() => setIndex((current) => (current + 1) % TOOLS.length), INTERVAL_MS)
    return () => window.clearInterval(timer)
  }, [paused, reducedMotion])

  const allNames = TOOLS.map((tool) => tool.name).join(' and ')

  return (
    <div className="flex flex-col items-center gap-3">
      <h1 className="max-w-3xl text-4xl font-semibold tracking-tight text-foreground sm:text-5xl lg:text-6xl animate-fade-in">
        Understand your{' '}
        {reducedMotion ? (
          allNames
        ) : (
          <>
            {/* Screen readers get every name once; the changing word is for sighted readers only. */}
            <span className="sr-only">{allNames}</span>
            {/* The names share one grid cell, so the widest one sets the width and the title never reflows. */}
            <span aria-hidden="true" className="inline-grid">
              {TOOLS.map((tool, position) => (
                <span
                  key={tool.name}
                  data-active={position === index}
                  className={cn(
                    'col-start-1 row-start-1 transition-[transform,opacity] duration-500 ease-out',
                    tool.className,
                    position === index ? 'translate-y-0 opacity-100' : 'translate-y-4 opacity-0'
                  )}
                >
                  {tool.name}
                </span>
              ))}
            </span>
          </>
        )}{' '}
        collections in seconds
      </h1>

      {!reducedMotion && (
        <button
          type="button"
          onClick={() => setPaused((current) => !current)}
          className="flex items-center gap-1.5 rounded-full px-3 py-1 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground"
        >
          {paused ? (
            <Play className="h-3 w-3" weight="fill" aria-hidden="true" />
          ) : (
            <Pause className="h-3 w-3" weight="fill" aria-hidden="true" />
          )}
          {paused ? 'Play title animation' : 'Pause title animation'}
        </button>
      )}
    </div>
  )
}
