import { useSyncExternalStore } from 'react'
import { CheckCircle, Circle, X } from '@phosphor-icons/react'
import { Button } from '@/components/ui/button'
import {
  dismissWalkthrough,
  isSampleSession,
  readWalkthrough,
  recordWalkthroughEvent,
  subscribeWalkthrough,
  walkthroughView,
} from '@/lib/walkthrough'

/** Snapshot of the stored state as one string, so `useSyncExternalStore` sees a stable value between changes. */
const snapshot = () => `${isSampleSession() ? 's' : 'r'}|${JSON.stringify(readWalkthrough())}`

/** Dismissible guided first finding. Shown only while a built-in sample is open. */
export function GuidedWalkthrough() {
  const key = useSyncExternalStore(subscribeWalkthrough, snapshot, () => 'r|{}')
  const [sample, state] = [key.startsWith('s'), readWalkthrough()]
  const view = walkthroughView(state, sample)
  if (!view.visible) return null

  return (
    <section
      aria-labelledby="walkthrough-title"
      data-testid="guided-walkthrough"
      className="mb-5 rounded-lg border border-primary/30 bg-primary/5 p-4"
    >
      <div className="flex items-start justify-between gap-3">
        <div>
          <p className="text-xs font-medium uppercase tracking-wider text-muted-foreground">Sample data</p>
          <h2 id="walkthrough-title" className="mt-1 text-base font-semibold">
            {view.completed ? 'You reviewed a finding from import to fix' : 'Your first finding, step by step'}
          </h2>
          <p className="mt-1 text-sm text-muted-foreground" aria-live="polite">
            {view.doneCount} of {view.steps.length} steps done
          </p>
        </div>
        <Button type="button" variant="ghost" size="sm" onClick={dismissWalkthrough} aria-label="Dismiss the walkthrough">
          <X className="h-4 w-4" aria-hidden="true" />
          Dismiss
        </Button>
      </div>
      <ol className="mt-3 space-y-2">
        {view.steps.map((step) => (
          <li key={step.id} className="flex items-start gap-2 text-sm" aria-current={step.current ? 'step' : undefined}>
            {step.done ? (
              <CheckCircle className="mt-0.5 h-4 w-4 shrink-0 text-primary" weight="fill" aria-label="Done" />
            ) : (
              <Circle className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-label="Not done yet" />
            )}
            <div className="min-w-0">
              <p className={step.current ? 'font-medium' : ''}>{step.title}</p>
              {step.current && <p className="mt-0.5 text-muted-foreground">{step.body}</p>}
              {step.current && step.id === 'manual' && (
                <Button type="button" size="sm" variant="secondary" className="mt-2" onClick={() => recordWalkthroughEvent('manual')}>
                  I rotated or revoked the credential
                </Button>
              )}
            </div>
          </li>
        ))}
      </ol>
    </section>
  )
}
