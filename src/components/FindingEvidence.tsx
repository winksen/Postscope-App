import { useEffect, useMemo, useRef, useState } from 'react'
import type { Finding } from '@/lib/auditor'
import type { ParsedRequest } from '@/lib/parser'
import type { SourceLocations } from '@/lib/loadedInput'
import { requestLabelById } from '@/lib/findingDisplay'
import { EXPAND_STEP, anchored, evidenceNotice, evidenceWindow, requestContext, shownToReach } from '@/lib/evidenceView'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'

/** Masked evidence (where each issue was found) plus CWE / OWASP references for a finding. Bounded: see `evidenceView.ts`. */
export function FindingEvidence({
  finding,
  requests,
  source,
}: {
  finding: Finding
  requests: ParsedRequest[]
  /** Where the finding is in the input's files (Bruno). Absent for a single-file format such as Postman. */
  source?: SourceLocations[string]
}) {
  const evidence = finding.evidence
  const entries = useMemo(() => anchored(evidence ?? []), [evidence])
  const byId = useMemo(() => new Map(requests.map((request) => [request.id, request])), [requests])
  const [requested, setRequested] = useState(0)
  const [wrap, setWrap] = useState(true)
  const more = useRef<HTMLButtonElement>(null)
  const heading = useRef<HTMLParagraphElement>(null)
  const hasRefs = !!finding.cwe || !!finding.owasp

  // A link with `#ev-...` opens the page that contains the entry and scrolls to it.
  useEffect(() => {
    const anchor = window.location.hash.slice(1)
    if (!anchor.startsWith('ev-')) return
    const needed = shownToReach(entries, anchor)
    if (needed === null) return
    setRequested((current) => Math.max(current, needed))
    requestAnimationFrame(() => document.getElementById(anchor)?.scrollIntoView({ block: 'center' }))
  }, [entries])

  if (!entries.length && !hasRefs && !source) return null
  const window_ = evidenceWindow(entries.length, requested)
  const reveal = () => {
    const next = window_.shown + window_.nextStep
    setRequested(next)
    // The button stays where it is so keyboard focus is not lost; once nothing is left to reveal, focus moves to the heading.
    if (next >= window_.shown + window_.revealable) requestAnimationFrame(() => heading.current?.focus())
  }

  return (
    <div className="space-y-3">
      {hasRefs && (
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="outline" className="font-mono text-[10px]">
            {finding.ruleId}
          </Badge>
          {finding.cwe && (
            <Badge variant="secondary" className="text-[10px]">
              {finding.cwe}
            </Badge>
          )}
          {finding.owasp && (
            <Badge variant="secondary" className="text-[10px]">
              OWASP {finding.owasp}
            </Badge>
          )}
        </div>
      )}
      {source && (
        <p className="text-xs text-muted-foreground" data-testid="evidence-source">
          <span className="font-medium uppercase tracking-wider">Found in</span>{' '}
          <span className="font-mono text-[11px] text-foreground">
            {source.file}:{source.line}
          </span>
          {source.precision === 'request' && (
            <span> (approximate, request line: the value is not on a line of its own, such as a body or a script)</span>
          )}
        </p>
      )}
      {entries.length > 0 && (
        <div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p ref={heading} tabIndex={-1} className="text-xs font-medium uppercase tracking-wider text-muted-foreground outline-hidden">
              Evidence <span className="normal-case tracking-normal">(values masked)</span>
            </p>
            <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <input type="checkbox" checked={wrap} onChange={(event) => setWrap(event.target.checked)} />
              Wrap long values
            </label>
          </div>
          <p className="mt-1 text-xs text-muted-foreground" role="status" aria-live="polite" data-testid="evidence-notice">
            {evidenceNotice(entries.length, finding.affected.length, window_)}
          </p>
          <ul id={`evidence-list-${finding.ruleId}`} className="mt-2 space-y-1.5">
            {entries.slice(0, window_.shown).map(({ entry, anchor }) => {
              const context = requestContext(entry.requestId ? byId.get(entry.requestId) : undefined)
              return (
                <li key={anchor} id={anchor} className="scroll-mt-24 rounded-lg bg-muted/40 px-3 py-2 text-xs">
                  <p className="font-medium text-foreground">
                    {entry.requestId ? requestLabelById(entry.requestId, requests) : 'Collection'}
                    <span className="font-normal text-muted-foreground"> · {entry.location}</span>
                  </p>
                  {context && <p className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground">{context}</p>}
                  {entry.preview && (
                    <p
                      className={`mt-0.5 font-mono text-[11px] text-muted-foreground ${wrap ? 'break-all' : 'overflow-x-auto whitespace-pre'}`}
                      tabIndex={wrap ? undefined : 0}
                    >
                      {entry.preview}
                    </p>
                  )}
                </li>
              )
            })}
          </ul>
          {window_.revealable > 0 && (
            <Button
              ref={more}
              type="button"
              variant="secondary"
              size="sm"
              className="mt-2"
              aria-controls={`evidence-list-${finding.ruleId}`}
              onClick={reveal}
            >
              Show {Math.min(EXPAND_STEP, window_.revealable)} more ({window_.revealable} left)
            </Button>
          )}
        </div>
      )}
    </div>
  )
}
