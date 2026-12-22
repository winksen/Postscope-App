import { useId, useMemo, useRef, useState, type FormEvent } from 'react'
import { FileArrowUp, X } from '@phosphor-icons/react'
import { MethodBadge } from './MethodBadge'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { compareWithContract } from '@/lib/openapi/browserContract'
import type { RequestMatch } from '@/lib/openapi/match'
import { MAX_OPENAPI_BYTES } from '@/lib/openapi/parse'
import type { ParsedCollection } from '@/lib/parser'

/** An OpenAPI description held in memory for this tab only. It is never stored or sent. */
export interface ContractFile {
  name: string
  text: string
}

interface ContractPanelProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  parsed: ParsedCollection
  file: ContractFile | null
  onFile: (file: ContractFile | null) => void
}

/** Rows shown per list; the rest is counted. */
const MAX_ROWS = 100
const MAX_VARIABLES = 20
const LEAD_VARIABLE = /^\{\{([^}]+)\}\}/

/** The variables that start a request URL, which need a base URL before the request can be matched. */
function leadingVariables(parsed: ParsedCollection): string[] {
  const names = new Set<string>()
  for (const request of parsed.requests) {
    const lead = LEAD_VARIABLE.exec(request.url.trim())
    if (lead) names.add(lead[1].trim())
  }
  return [...names].sort().slice(0, MAX_VARIABLES)
}

function describeMatch(match: RequestMatch): string {
  if (match.operation) return match.status === 'probable' ? `${match.operation} (probable)` : match.operation
  if (match.candidates) return `Ambiguous: ${match.candidates.join(' or ')}`
  switch (match.reason) {
    case 'method-mismatch':
      return `No ${match.method} operation; the path allows ${(match.allowed ?? []).join(', ')}`
    case 'server-mismatch':
      return 'The host does not match a server of the description'
    case 'unbound-variable':
      return `{{${match.variable}}} has no base URL`
    case 'invalid-url':
      return 'The URL could not be read'
    default:
      return 'No operation has this path'
  }
}

function SectionTitle({ children }: { children: string }) {
  return <h3 className="text-xs font-medium uppercase tracking-wider text-muted-foreground">{children}</h3>
}

function More({ total }: { total: number }) {
  return total > MAX_ROWS ? <p className="text-xs text-muted-foreground">+ {total - MAX_ROWS} more</p> : null
}

/**
 * Compares the loaded collection with an OpenAPI description, on the main thread. What it shows is a review aid: it is not a
 * finding, it does not change the score, and it disappears with the tab.
 */
export function ContractPanel({ open, onOpenChange, parsed, file, onFile }: ContractPanelProps) {
  const fileInput = useRef<HTMLInputElement>(null)
  const formId = useId()
  const [readError, setReadError] = useState<string | null>(null)
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [bindings, setBindings] = useState<Record<string, string>>({})
  const variables = useMemo(() => leadingVariables(parsed), [parsed])
  const result = useMemo(() => (file ? compareWithContract(file.text, parsed, bindings) : null), [file, parsed, bindings])
  const names = useMemo(() => new Map(parsed.requests.map((request) => [request.id, request.name])), [parsed])

  const chooseFile = async (chosen: File) => {
    setReadError(null)
    if (chosen.size > MAX_OPENAPI_BYTES) {
      setReadError(`The document is larger than ${MAX_OPENAPI_BYTES} bytes.`)
      return
    }
    try {
      onFile({ name: chosen.name, text: await chosen.text() })
    } catch {
      setReadError('The browser was unable to read this file.')
    }
  }

  const submit = (event: FormEvent) => {
    event.preventDefault()
    setBindings({ ...drafts })
  }

  const reached = result?.ok
    ? new Set(
        result.match.matches.flatMap((match) =>
          (match.status === 'exact' || match.status === 'probable') && match.operation ? [match.operation] : []
        )
      )
    : new Set<string>()
  const totalOperations = result?.ok ? reached.size + result.match.uncovered.length : 0

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[85vh] max-w-3xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Compare with an API description</DialogTitle>
          <DialogDescription>
            Choose an OpenAPI 3.0 or 3.1 file to see which of its operations this collection covers and where the declared authentication
            differs. It is read in your browser and kept only while this tab is open. The result is not a finding and does not change the
            score.
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-wrap items-center gap-2">
          <input
            ref={fileInput}
            type="file"
            accept=".yaml,.yml,.json,application/json,application/yaml"
            className="sr-only"
            aria-label="Choose an OpenAPI file"
            tabIndex={-1}
            onChange={(event) => {
              const chosen = event.target.files?.[0]
              event.target.value = ''
              if (chosen) void chooseFile(chosen)
            }}
          />
          <Button type="button" variant="secondary" size="sm" className="gap-2" onClick={() => fileInput.current?.click()}>
            <FileArrowUp className="h-4 w-4" weight="fill" />
            {file ? 'Choose another file' : 'Choose OpenAPI file'}
          </Button>
          {file && (
            <>
              <Badge variant="secondary" className="max-w-xs truncate">
                {file.name}
              </Badge>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="gap-2"
                onClick={() => {
                  setReadError(null)
                  onFile(null)
                }}
              >
                <X className="h-4 w-4" />
                Clear
              </Button>
            </>
          )}
        </div>

        {readError && (
          <p role="alert" className="text-sm text-destructive-text">
            {readError}
          </p>
        )}
        {!file && !readError && <p className="text-sm text-muted-foreground">No API description chosen yet.</p>}
        {result && !result.ok && (
          <p role="alert" className="text-sm text-destructive-text">
            {result.message}
          </p>
        )}

        {file && variables.length > 0 && (
          <form id={formId} className="flex flex-col gap-3 rounded-lg bg-muted/45 p-4" onSubmit={submit}>
            <p className="text-sm text-muted-foreground">
              Requests that start with a variable are matched only once you give its base URL. Nothing is inferred from its value.
            </p>
            {variables.map((name) => (
              <div key={name} className="flex flex-col gap-2">
                <Label htmlFor={`${formId}-${name}`}>{`Base URL for {{${name}}}`}</Label>
                <Input
                  id={`${formId}-${name}`}
                  value={drafts[name] ?? ''}
                  placeholder="https://api.example.com/v1"
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(event) => setDrafts((current) => ({ ...current, [name]: event.target.value }))}
                />
              </div>
            ))}
            <div>
              <Button type="submit" size="sm">
                Compare
              </Button>
            </div>
          </form>
        )}

        {result?.ok && (
          <div className="flex flex-col gap-6">
            {result.match.unboundVariables.length > 0 && (
              <p className="text-sm text-[hsl(var(--warning-text))]" data-testid="contract-unbound">
                Not matched until bound: {result.match.unboundVariables.map((name) => `{{${name}}}`).join(', ')}.
              </p>
            )}

            <section className="flex flex-col gap-3" data-testid="contract-coverage" aria-label="Operation coverage">
              <SectionTitle>Operation coverage</SectionTitle>
              <p className="text-2xl font-semibold tabular-nums tracking-tight">
                {reached.size} of {totalOperations} operations covered
              </p>
              <div className="flex flex-wrap gap-2 text-xs">
                <Badge variant="success">{result.match.counts.exact} exact</Badge>
                <Badge variant="secondary">{result.match.counts.probable} probable</Badge>
                <Badge variant="secondary">{result.match.counts.ambiguous} ambiguous</Badge>
                <Badge variant="outline">{result.match.counts.unmatched} unmatched</Badge>
              </div>
              {result.match.uncovered.length > 0 && (
                <div className="flex flex-col gap-1">
                  <p className="text-sm font-medium">No request reaches</p>
                  <ul className="list-disc space-y-1 pl-5 text-sm">
                    {result.match.uncovered.slice(0, MAX_ROWS).map((operation) => (
                      <li key={operation} className="break-all">
                        {operation}
                      </li>
                    ))}
                  </ul>
                  <More total={result.match.uncovered.length} />
                </div>
              )}
              <ul className="flex flex-col divide-y divide-border rounded-lg border border-border text-sm">
                {result.match.matches.slice(0, MAX_ROWS).map((match) => (
                  <li key={match.requestId} className="flex min-w-0 flex-wrap items-center gap-2 px-3 py-2">
                    <MethodBadge method={match.method} />
                    <span className="min-w-0 truncate font-medium">{names.get(match.requestId) ?? match.requestId}</span>
                    <span className="min-w-0 flex-1 break-all text-muted-foreground">{describeMatch(match)}</span>
                  </li>
                ))}
              </ul>
              <More total={result.match.matches.length} />
              {result.match.clarifications.length > 0 && (
                <ul className="list-disc space-y-1 pl-5 text-sm text-muted-foreground">
                  {result.match.clarifications.slice(0, MAX_ROWS).map((line, index) => (
                    <li key={index} className="break-all">
                      {line}
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <section className="flex flex-col gap-3" data-testid="contract-drift" aria-label="Declared authentication">
              <SectionTitle>Declared authentication</SectionTitle>
              <p className="text-sm text-muted-foreground">{result.drift.notice}</p>
              <p className="text-sm tabular-nums">
                {result.drift.drifts.length} difference{result.drift.drifts.length === 1 ? '' : 's'}, {result.drift.consistent} consistent,{' '}
                {result.drift.skipped} not compared
              </p>
              {result.drift.drifts.length > 0 && (
                <ul className="flex flex-col divide-y divide-border rounded-lg border border-border text-sm">
                  {result.drift.drifts.slice(0, MAX_ROWS).map((drift, index) => (
                    <li key={index} className="flex flex-col gap-1 px-3 py-2">
                      <div className="flex min-w-0 flex-wrap items-center gap-2">
                        <Badge variant={drift.severity === 'warning' ? 'warning' : 'secondary'}>
                          {drift.severity === 'warning' ? 'Mismatch' : 'Note'}
                        </Badge>
                        <span className="min-w-0 truncate font-medium">{names.get(drift.requestId) ?? drift.requestId}</span>
                        <span className="break-all text-muted-foreground">{drift.operation}</span>
                      </div>
                      <p>{drift.message}</p>
                    </li>
                  ))}
                </ul>
              )}
              <More total={result.drift.drifts.length} />
            </section>

            <section className="flex flex-col gap-3" aria-label="Examples in the description">
              <SectionTitle>Examples in the description</SectionTitle>
              <p className="text-sm tabular-nums">
                {result.examples.checked} example{result.examples.checked === 1 ? '' : 's'} checked, {result.examples.issues.length} problem
                {result.examples.issues.length === 1 ? '' : 's'}
              </p>
              {result.examples.issues.length > 0 && (
                <ul className="list-disc space-y-1 pl-5 text-sm">
                  {result.examples.issues.slice(0, MAX_ROWS).map((issue, index) => (
                    <li key={index} className="break-all">
                      {issue.operation}: {issue.message}
                    </li>
                  ))}
                </ul>
              )}
              <More total={result.examples.issues.length} />
              {result.examples.unsupported.length > 0 && (
                <p className="text-sm text-muted-foreground">
                  Not checked, unsupported schema keywords in {result.examples.unsupported.length} operation
                  {result.examples.unsupported.length === 1 ? '' : 's'}.
                </p>
              )}
            </section>

            {result.diagnostics.length > 0 && (
              <section className="flex flex-col gap-3" data-testid="contract-diagnostics" aria-label="Not read">
                <SectionTitle>Not read</SectionTitle>
                <ul className="list-disc space-y-1 pl-5 text-sm text-muted-foreground">
                  {result.diagnostics.map((line, index) => (
                    <li key={index} className="break-all">
                      {line}
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}
