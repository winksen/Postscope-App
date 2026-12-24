import { useEffect, useState } from 'react'
import { cn } from '@/lib/utils'

/** What the app works with. Postman and Bruno collections are opened; an OpenAPI description is compared against one. */
const TOOLS = [
  { name: 'Postman', noun: 'collections', className: 'text-orange-700 dark:text-orange-400' },
  { name: 'Bruno', noun: 'collections', className: 'text-yellow-700 dark:text-yellow-400' },
  { name: 'OpenAPI', noun: 'specs', className: 'text-emerald-700 dark:text-emerald-400' },
] as const

const INTERVAL_MS = 2600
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

/**
 * The hero title. The middle line changes from one tool to the next: the old line leaves upwards before the new one
 * arrives from below, so two words are never drawn over each other. It holds while the pointer is over it.
 */
export function RotatingToolTitle() {
  const reducedMotion = useReducedMotion()
  const [hovered, setHovered] = useState(false)
  const [index, setIndex] = useState(0)

  useEffect(() => {
    if (hovered || reducedMotion) return
    const timer = window.setInterval(() => setIndex((current) => (current + 1) % TOOLS.length), INTERVAL_MS)
    return () => window.clearInterval(timer)
  }, [hovered, reducedMotion])

  const previous = (index + TOOLS.length - 1) % TOOLS.length

  return (
    <h1
      className="max-w-3xl text-4xl font-semibold tracking-tight text-foreground sm:text-5xl lg:text-[2.5rem] lg:leading-tight xl:text-5xl xl:leading-tight animate-fade-in"
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
    >
      <span className="block">Understand your</span>{' '}
      {reducedMotion ? (
        <span className="block">
          <span className={TOOLS[0].className}>{TOOLS[0].name}</span>, <span className={TOOLS[1].className}>{TOOLS[1].name}</span> and{' '}
          <span className={TOOLS[2].className}>{TOOLS[2].name}</span> files
        </span>
      ) : (
        <>
          {/* Screen readers get every name once; the changing line is for sighted readers only. */}
          <span className="sr-only">Postman collections, Bruno collections and OpenAPI specs</span>
          {/* The lines share one grid cell and are each centered, so nothing around them moves. */}
          <span aria-hidden="true" className="grid">
            {TOOLS.map((tool, position) => (
              <span
                key={tool.name}
                data-active={position === index}
                className={cn(
                  'col-start-1 row-start-1 ease-out',
                  position === index && 'translate-y-0 opacity-100 transition-[translate,opacity] delay-200 duration-500',
                  position === previous && '-translate-y-5 opacity-0 transition-[translate,opacity] duration-200',
                  position !== index && position !== previous && 'translate-y-5 opacity-0'
                )}
              >
                <span className={tool.className}>{tool.name}</span> {tool.noun}
              </span>
            ))}
          </span>
        </>
      )}{' '}
      <span className="block">in seconds</span>
    </h1>
  )
}
