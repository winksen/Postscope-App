import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import type { AuditOptions } from '@/lib/auditor'
import { parseCollection } from '@/lib/parser'
import { findingImpact, summarizePolicyChange, type FindingImpact } from '@/lib/policyDiff'
import { resolvePolicy } from '@/lib/policy'
import { parseProjectConfig, type ProjectConfig } from '@/lib/projectConfig'
import { OPTIONAL_PACK_IDS, packMode, rulePacksFromModes, type PackMode, type RulePackId } from '@/lib/rulePacks'
import { RULE_LIST } from '@/lib/rules'
import { isSeverity, type Severity } from '@/lib/severity'
import {
  ConflictError,
  PolicyInvalidError,
  SignInRequiredError,
  getPolicy,
  listLibrary,
  listProjects,
  loadCollectionText,
  publishPolicy,
  type LibraryItem,
  type PolicyState,
  type TeamProject,
} from '@/lib/teamApi'
import { downloadTextFile } from '@/lib/download'

interface PolicyPageProps {
  /** What the deployment sets for everyone (read only here). */
  deployment?: AuditOptions
  governed?: boolean
  requiredRules?: string[]
}

const NO_RULES: string[] = []

/**
 * Policy editor for a project: structured rule, severity and pack settings, import and export of `.postscope.json`, live
 * validation with the same parser the CLI uses, a plain language summary of what changes and the findings that change on a
 * real collection, all before anything is published. Settings the deployment fixes are shown as inherited and locked.
 */
export function PolicyPage({ deployment = {}, governed = false, requiredRules = NO_RULES }: PolicyPageProps) {
  const [projects, setProjects] = useState<TeamProject[]>([])
  const [projectId, setProjectId] = useState('')
  const [state, setState] = useState<PolicyState | null>(null)
  const [draft, setDraft] = useState<ProjectConfig>({})
  const [filter, setFilter] = useState('')
  const [problems, setProblems] = useState<string[]>([])
  const [message, setMessage] = useState<string | null>(null)
  const [conflict, setConflict] = useState(false)
  const [signIn, setSignIn] = useState<string | null>(null)
  const [items, setItems] = useState<LibraryItem[]>([])
  const [sample, setSample] = useState('')
  const [impact, setImpact] = useState<FindingImpact | null>(null)
  const fileInput = useRef<HTMLInputElement>(null)

  const fail = useCallback((error: unknown) => {
    if (error instanceof SignInRequiredError) setSignIn(error.loginUrl)
    else if (error instanceof PolicyInvalidError) setProblems(error.errors)
    else setMessage(error instanceof Error ? error.message : 'Something went wrong.')
  }, [])

  useEffect(() => {
    listProjects()
      .then((list) => {
        setProjects(list)
        setProjectId((current) => current || list[0]?.id || '')
      })
      .catch(fail)
  }, [fail])

  const load = useCallback(
    (id: string) => {
      setConflict(false)
      setImpact(null)
      getPolicy(id)
        .then((loaded) => {
          setState(loaded)
          setDraft((loaded.published?.policy as ProjectConfig | undefined) ?? {})
        })
        .catch(fail)
      listLibrary({ limit: 50, latest: true })
        .then((page) => setItems(page.collections))
        .catch(() => setItems([]))
    },
    [fail]
  )
  useEffect(() => {
    if (projectId) load(projectId)
  }, [projectId, load])

  const current = projects.find((project) => project.id === projectId)
  const canEdit = current?.role === 'admin'
  const published = (state?.published?.policy as ProjectConfig | undefined) ?? null

  // The draft as a document: what is validated, summarized, exported and published.
  const document = useMemo(() => ({ policyVersion: 1, ...draft }), [draft])
  const validation = useMemo(() => parseProjectConfig(document), [document])
  const summary = useMemo(() => summarizePolicyChange(published, validation.config), [published, validation.config])

  const locked = useMemo(() => {
    const rules = new Set<string>([...(deployment.disabledRules ?? []), ...requiredRules])
    return governed ? rules : new Set<string>()
  }, [deployment, governed, requiredRules])

  const disabled = new Set(draft.disabledRules ?? [])
  const update = (change: Partial<ProjectConfig>) => {
    setProblems([])
    setDraft((previous) => ({ ...previous, ...change }))
  }
  const toggleRule = (id: string) => {
    const next = new Set(disabled)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    update({ disabledRules: [...next].sort() })
  }
  const setSeverity = (id: string, value: string) => {
    const overrides = { ...(draft.severityOverrides ?? {}) }
    if (isSeverity(value)) overrides[id] = value as Severity
    else delete overrides[id]
    update({ severityOverrides: overrides })
  }
  const setPack = (id: RulePackId, mode: PackMode) => {
    const modes = Object.fromEntries(OPTIONAL_PACK_IDS.map((pack) => [pack, packMode(draft.rulePacks, pack)])) as Record<
      RulePackId,
      PackMode
    >
    modes[id] = mode
    update({ rulePacks: rulePacksFromModes(modes) })
  }

  const importFile = async (file: File) => {
    setMessage(null)
    try {
      const parsed = parseProjectConfig(JSON.parse(await file.text()))
      if (parsed.errors.length) {
        setProblems(parsed.errors)
        setMessage(`${file.name} was not loaded: it has ${parsed.errors.length} problem(s).`)
        return
      }
      setProblems([])
      setDraft(parsed.config)
      setMessage(
        parsed.migratedFrom !== undefined
          ? `${file.name} was loaded and brought up to the current policy format. Review the summary, then publish.`
          : `${file.name} was loaded. Review the summary, then publish.`
      )
    } catch {
      setProblems(['The file is not valid JSON.'])
    }
  }

  const exportPolicy = () => downloadTextFile('.postscope.json', `${JSON.stringify(document, null, 2)}\n`, 'application/json')

  const preview = async () => {
    setMessage(null)
    try {
      const parsed = parseCollection(JSON.parse(await loadCollectionText(projectId, sample)))
      const audit = (config: ProjectConfig | null) =>
        resolvePolicy({ deployment, project: config ?? {}, ...(governed ? { minimums: { ...deployment, requiredRules } } : {}) }).policy
          .audit
      setImpact(findingImpact(parsed, audit(published), audit(validation.config)))
    } catch (error) {
      fail(error)
    }
  }

  const publish = async () => {
    setMessage(null)
    setProblems([])
    try {
      const saved = await publishPolicy(projectId, document, state?.version ?? 0)
      setMessage(`Published version ${saved.version}.`)
      setConflict(false)
      load(projectId)
    } catch (error) {
      if (error instanceof ConflictError) {
        setConflict(true)
        setMessage('Someone published a newer version first. Reload to see it, then apply your changes again.')
      } else fail(error)
    }
  }

  if (signIn)
    return (
      <main className="mx-auto max-w-2xl p-8">
        <h1 className="text-2xl font-semibold">Project policy</h1>
        <p className="mt-4 text-muted-foreground">Sign in to edit a project policy.</p>
        <Button className="mt-4" onClick={() => window.location.assign(signIn)}>
          Sign in
        </Button>
      </main>
    )

  const needle = filter.trim().toLowerCase()
  const rules = RULE_LIST.filter((rule) => !needle || `${rule.id} ${rule.title}`.toLowerCase().includes(needle))

  return (
    <main className="mx-auto max-w-5xl space-y-6 p-8">
      <h1 className="text-2xl font-semibold">Project policy</h1>
      <p className="text-sm">
        <a className="underline" href="/library">
          Project library
        </a>{' '}
        ·{' '}
        <a className="underline" href="/team">
          Team
        </a>
      </p>
      {projects.length === 0 ? (
        <p className="text-muted-foreground">You are not a member of any project yet. Ask an administrator to add you.</p>
      ) : (
        <>
          <label className="block text-sm">
            Project
            <select
              className="mt-1 block w-full rounded-md border bg-background p-2"
              value={projectId}
              onChange={(event) => setProjectId(event.target.value)}
            >
              {projects.map((project) => (
                <option key={project.id} value={project.id}>
                  {project.name}
                </option>
              ))}
            </select>
          </label>
          {!canEdit && (
            <p className="text-sm text-muted-foreground">
              Only project administrators can publish a policy. You can read it and try changes.
            </p>
          )}

          <Card>
            <CardHeader>
              <CardTitle>Inherited from the deployment</CardTitle>
              <CardDescription>
                {governed
                  ? 'Governed policy: these settings are minimums. A project can add to them but cannot weaken them.'
                  : 'These are the defaults for everyone. A project policy can change them.'}
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-1 text-sm">
              <p>Rules switched off: {(deployment.disabledRules ?? []).join(', ') || 'none'}</p>
              <p>
                Severities set:{' '}
                {Object.entries(deployment.severityOverrides ?? {})
                  .map(([rule, severity]) => `${rule}=${severity}`)
                  .join(', ') || 'none'}
              </p>
              <p>Rules that must stay on: {requiredRules.join(', ') || 'none'}</p>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>Rules</CardTitle>
              <CardDescription>
                Switch rules off or change their severity for this project. Locked rows are fixed by the deployment.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              <Input
                aria-label="Filter rules"
                placeholder="Filter rules"
                value={filter}
                onChange={(event) => setFilter(event.target.value)}
              />
              <div className="max-h-96 overflow-auto">
                <table className="w-full text-left text-sm">
                  <thead>
                    <tr>
                      <th scope="col">Rule</th>
                      <th scope="col">Off</th>
                      <th scope="col">Severity</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rules.map((rule) => {
                      const fixed = locked.has(rule.id)
                      return (
                        <tr key={rule.id} className="border-t">
                          <td className="py-1">
                            <span className="font-medium">{rule.id}</span> <span className="text-muted-foreground">{rule.title}</span>
                            {fixed && <span className="ml-2 text-xs">(locked by the deployment)</span>}
                          </td>
                          <td>
                            <input
                              type="checkbox"
                              aria-label={`Switch off ${rule.id}`}
                              checked={disabled.has(rule.id) || (governed && (deployment.disabledRules ?? []).includes(rule.id))}
                              disabled={!canEdit || fixed}
                              onChange={() => toggleRule(rule.id)}
                            />
                          </td>
                          <td>
                            <select
                              aria-label={`Severity of ${rule.id}`}
                              className="rounded-md border bg-background p-1"
                              value={draft.severityOverrides?.[rule.id] ?? ''}
                              disabled={!canEdit}
                              onChange={(event) => setSeverity(rule.id, event.target.value)}
                            >
                              <option value="">Default ({rule.severity})</option>
                              <option value="critical">critical</option>
                              <option value="warning">warning</option>
                              <option value="info">info</option>
                            </select>
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
              <div className="flex flex-wrap gap-4 text-sm">
                {OPTIONAL_PACK_IDS.map((id) => (
                  <label key={id} className="flex items-center gap-2">
                    {id}
                    <select
                      aria-label={`Pack ${id}`}
                      className="rounded-md border bg-background p-1"
                      value={packMode(draft.rulePacks, id)}
                      disabled={!canEdit}
                      onChange={(event) => setPack(id, event.target.value as PackMode)}
                    >
                      <option value="auto">auto</option>
                      <option value="on">on</option>
                      <option value="off">off</option>
                    </select>
                  </label>
                ))}
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>Import and export</CardTitle>
              <CardDescription>The same .postscope.json the command line reads. An invalid file is never loaded.</CardDescription>
            </CardHeader>
            <CardContent className="flex flex-wrap gap-2">
              <input
                ref={fileInput}
                type="file"
                accept="application/json,.json"
                className="sr-only"
                aria-label="Import a .postscope.json file"
                onChange={(event) => {
                  const file = event.target.files?.[0]
                  if (file) void importFile(file)
                  event.target.value = ''
                }}
              />
              <Button variant="outline" onClick={() => fileInput.current?.click()}>
                Import .postscope.json
              </Button>
              <Button variant="outline" onClick={exportPolicy} disabled={validation.errors.length > 0}>
                Export .postscope.json
              </Button>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>Before you publish</CardTitle>
              <CardDescription>Version {state?.version ?? 0} is published. This is what would change.</CardDescription>
            </CardHeader>
            <CardContent className="space-y-3 text-sm">
              {validation.errors.length > 0 || problems.length > 0 ? (
                <ul role="alert" className="list-disc pl-5">
                  {[...new Set([...validation.errors, ...problems])].map((error) => (
                    <li key={error}>{error}</li>
                  ))}
                </ul>
              ) : summary.length === 0 ? (
                <p>No change from the published policy.</p>
              ) : (
                <ul aria-label="Change summary" className="list-disc pl-5">
                  {summary.map((line) => (
                    <li key={line}>{line}</li>
                  ))}
                </ul>
              )}
              <div className="flex flex-wrap items-center gap-2">
                <select
                  aria-label="Collection to try the change on"
                  className="rounded-md border bg-background p-2"
                  value={sample}
                  onChange={(event) => {
                    setSample(event.target.value)
                    setImpact(null)
                  }}
                >
                  <option value="">Choose a saved collection</option>
                  {items.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.name}
                    </option>
                  ))}
                </select>
                <Button variant="outline" disabled={!sample || validation.errors.length > 0} onClick={() => void preview()}>
                  Show which findings change
                </Button>
              </div>
              {impact && (
                <div aria-label="Findings that change">
                  {impact.appear.length + impact.disappear.length + impact.changed.length === 0 ? (
                    <p>No finding changes on this collection.</p>
                  ) : (
                    <ul className="list-disc pl-5">
                      {impact.appear.map((item) => (
                        <li key={`a-${item.ruleId}`}>
                          New: {item.ruleId} ({item.severity})
                        </li>
                      ))}
                      {impact.disappear.map((item) => (
                        <li key={`d-${item.ruleId}`}>
                          Gone: {item.ruleId} ({item.severity})
                        </li>
                      ))}
                      {impact.changed.map((item) => (
                        <li key={`c-${item.ruleId}`}>
                          {item.ruleId}: {item.from} to {item.to}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
              {message && <p role="status">{message}</p>}
              <div className="flex gap-2">
                {conflict && (
                  <Button variant="outline" onClick={() => load(projectId)}>
                    Reload the published policy
                  </Button>
                )}
                <Button onClick={() => void publish()} disabled={!canEdit || validation.errors.length > 0 || summary.length === 0}>
                  Publish
                </Button>
              </div>
            </CardContent>
          </Card>
        </>
      )}
    </main>
  )
}
