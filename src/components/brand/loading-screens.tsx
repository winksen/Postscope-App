import { useState } from 'react'
import { LogoLoader } from '@/components/brand/logo'
import { readStorage, writeStorage } from '@/lib/safeStorage'
import { cn } from '@/lib/utils'

/** Shown while a page or the server settings load. It appears after a short delay, so a fast load does not flash. */
export function LoadingMark({ className }: { className?: string }) {
  return (
    <div className={cn('flex items-center justify-center', className)} role="status">
      <span className="sr-only">Loading...</span>
      <div className="animate-logo-appear">
        <LogoLoader className="h-16 w-16" />
      </div>
    </div>
  )
}

const SEEN_KEY = 'postscope-intro-seen'

/**
 * One run of the loader over the first page of a browser tab. It never blocks a click, and it is skipped with reduced
 * motion.
 */
export function IntroSplash() {
  const [show, setShow] = useState(
    () => !readStorage(SEEN_KEY, 'session') && !window.matchMedia('(prefers-reduced-motion: reduce)').matches
  )
  if (!show) return null

  return (
    <div
      className="pointer-events-none fixed inset-0 z-100 flex items-center justify-center bg-background animate-logo-splash"
      aria-hidden="true"
      onAnimationEnd={(event) => {
        // The loader inside has animations of its own, which bubble up to here.
        if (event.target !== event.currentTarget) return
        writeStorage(SEEN_KEY, '1', 'session')
        setShow(false)
      }}
    >
      <LogoLoader className="h-24 w-24" />
    </div>
  )
}
