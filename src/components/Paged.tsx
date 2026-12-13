import { useState, type ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import { PAGE_SIZE, pageWindow } from '@/lib/pageWindow'

/**
 * Renders a long list a page at a time. The total is always announced, and the button keeps focus, so a keyboard user
 * reaches every item by pressing it again and tabbing back.
 */
export function Paged<T>({ items, label, children }: { items: readonly T[]; label: string; children: (visible: T[]) => ReactNode }) {
  const [requested, setRequested] = useState(PAGE_SIZE)
  const window_ = pageWindow(items.length, requested)
  return (
    <>
      {children(items.slice(0, window_.shown))}
      {items.length > PAGE_SIZE && (
        <div className="mt-2 flex items-center gap-3 text-xs text-muted-foreground">
          <span role="status">
            Showing {window_.shown} of {items.length} {label}
          </span>
          {window_.next > 0 && (
            <Button type="button" variant="secondary" size="sm" onClick={() => setRequested(window_.shown + window_.next)}>
              Show {window_.next} more
            </Button>
          )}
        </div>
      )}
    </>
  )
}
