import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { parseCustomRules } from '@/lib/customRules'
import { runWithDeadline, type TaskWorker } from '@/lib/deadlineWorker'
import { parseCollection, type ParsedCollection } from '@/lib/parser'
import { parseExamples, WORKBENCH_LIMITS, type WorkbenchResult } from '@/lib/ruleWorkbench'
import RuleWorker from '@/workers/ruleWorkbench.worker?worker'

const STARTER_RULES = `[
  {
    "id": "CUSTOM_TRACE_HEADER",
    "title": "Requests carry a trace header",
    "description": "Support needs X-Trace-Id to follow a call.",
    "recommendation": "Add an X-Trace-Id header.",
    "severity": "info",
    "action": "report",
    "check": { "selector": "request.header", "name": "X-Trace-Id", "op": "present" }
  }
]`

const STARTER_EXAMPLES = `[
  { "rule": "CUSTOM_TRACE_HEADER", "name": "No header", "expect": "report" },
  { "rule": "CUSTOM_TRACE_HEADER", "name": "With header", "expect": "pass", "headers": { "X-Trace-Id": "{{traceId}}" } }
]`

const OUTCOME_LABEL = { ok: 'As expected', missed: 'Missed', 'false-positive': 'False positive', 'unknown-rule': 'No such rule' }
const TEXTAREA = 'h-64 w-full rounded-md border border-input bg-background p-3 font-mono text-xs'

const readJson = (text: string, label: string): unknown => {
  if (text.length > WORKBENCH_LIMITS.textChars) throw new Error(`${label} are too long.`)
  try {
    return JSON.parse(text)
  } catch {
    throw new Error(`${label} are not valid JSON.`)
  }
}

/** Write rules, check them against examples and a collection, then copy them into `.postscope.json` yourself. */
export function RuleWorkbenchPage() {
  const [rules, setRules] = useState(STARTER_RULES)
  const [examples, setExamples] = useState(STARTER_EXAMPLES)
  const [collection, setCollection] = useState<{ name: string; parsed: ParsedCollection } | null>(null)
  const [disabled, setDisabled] = useState<string[]>([])
  const [result, setResult] = useState<WorkbenchResult | null>(null)
  const [problems, setProblems] = useState<string[]>([])
  const [running, setRunning] = useState(false)

  const load = async (file: File) => {
    setProblems([])
    try {
      setCollection({ name: file.name, parsed: parseCollection(JSON.parse(await file.text())) })
      setResult(null)
    } catch {
      setProblems([`${file.name} is not a Postman collection.`])
    }
  }

  const run = async (off = disabled) => {
    setProblems([])
    setResult(null)
    try {
      const set = parseCustomRules(readJson(rules, 'Rules'))
      const list = parseExamples(readJson(examples, 'Examples'))
      if (!set.ok || !list.ok) {
        setProblems([...(set.ok ? [] : set.errors), ...(list.ok ? [] : list.errors)])
        return
      }
      setRunning(true)
      setResult(
        await runWithDeadline<WorkbenchResult>(
          () => new RuleWorker() as unknown as TaskWorker,
          [set.set, list.examples, collection?.parsed, off],
          WORKBENCH_LIMITS.deadlineMs
        )
      )
    } catch (error) {
      setProblems([error instanceof Error ? error.message : 'The preview could not run.'])
    } finally {
      setRunning(false)
    }
  }

  const toggle = (id: string) => {
    const next = disabled.includes(id) ? disabled.filter((entry) => entry !== id) : [...disabled, id]
    setDisabled(next)
    void run(next)
  }

  return (
    <main className="mx-auto max-w-5xl space-y-6 p-8">
      <h1 className="text-2xl font-semibold">Rule workbench</h1>
      <p className="text-muted-foreground">
        Rules are previewed in this browser only. Nothing is saved or published. To use them, copy them into the customRules key of
        .postscope.json.
      </p>
      <div className="grid gap-4 md:grid-cols-2">
        <label className="space-y-2 text-sm font-medium">
          Rules
          <textarea className={TEXTAREA} spellCheck={false} value={rules} onChange={(event) => setRules(event.target.value)} />
        </label>
        <label className="space-y-2 text-sm font-medium">
          Examples
          <textarea className={TEXTAREA} spellCheck={false} value={examples} onChange={(event) => setExamples(event.target.value)} />
        </label>
      </div>
      <div className="flex flex-wrap items-center gap-4">
        <label className="text-sm">
          Collection (optional){' '}
          <input type="file" accept=".json" onChange={(event) => event.target.files?.[0] && void load(event.target.files[0])} />
        </label>
        <Button onClick={() => void run()} disabled={running}>
          {running ? 'Running' : 'Run preview'}
        </Button>
      </div>
      {problems.length > 0 && (
        <ul role="alert" className="list-disc pl-5 text-sm text-destructive">
          {problems.map((problem) => (
            <li key={problem}>{problem}</li>
          ))}
        </ul>
      )}
      {result && (
        <div className="space-y-4" aria-live="polite">
          {result.truncated && <p className="text-sm">The preview stopped at its limit, so some matches are not listed.</p>}
          <Card>
            <CardHeader>
              <CardTitle>Examples</CardTitle>
            </CardHeader>
            <CardContent>
              <ul className="space-y-1 text-sm">
                {result.examples.map((example, index) => (
                  <li key={index} className={example.outcome === 'ok' ? '' : 'font-medium text-destructive'}>
                    {OUTCOME_LABEL[example.outcome]}: {example.rule}, {example.name} (should {example.expect})
                  </li>
                ))}
              </ul>
            </CardContent>
          </Card>
          {result.rules.map((rule) => (
            <Card key={rule.ruleId}>
              <CardHeader>
                <CardTitle>{rule.title}</CardTitle>
              </CardHeader>
              <CardContent className="space-y-2 text-sm">
                <label className="flex items-center gap-2">
                  <input type="checkbox" checked={!disabled.includes(rule.ruleId)} onChange={() => toggle(rule.ruleId)} />
                  Preview {rule.ruleId}
                </label>
                {rule.missingExamples.length > 0 && <p>Add an example that should {rule.missingExamples.join(' and one that should ')}.</p>}
                {collection && !rule.off && (
                  <>
                    <p>
                      {rule.matched} match(es) in {collection.name}
                    </p>
                    <ul className="list-disc pl-5">
                      {rule.matches.map((match, index) => (
                        <li key={index}>
                          {match.request}: {match.location}
                        </li>
                      ))}
                    </ul>
                    {rule.passed.length > 0 && <p className="text-muted-foreground">Accepted: {rule.passed.join(', ')}</p>}
                  </>
                )}
              </CardContent>
            </Card>
          ))}
        </div>
      )}
    </main>
  )
}
