import { Paged } from '@/components/Paged'
import { useEffect, useMemo, useState } from 'react'
import {
  CheckCircle as BadgeCheck,
  DownloadSimple as Download,
  ArrowCounterClockwise as RotateCcw,
  SlidersHorizontal,
  MagicWand as Wand2,
  Wrench,
} from '@phosphor-icons/react'
import { StatCard } from '../components/StatCard'
import type { AuditOptions, Finding } from '../lib/auditor'
import type { ParsedCollection } from '../lib/parser'
import { calculateScore, getActiveScoreWeights, type ScoreBreakdown } from '../lib/scorer'
import { simulateRepair } from '../lib/repairSimulation'
import { buildRepairDiff, repairDiffReport } from '../lib/repairDiff'
import { verifyRepairedCollection, type RepairVerification } from '../lib/repairVerification'
import { ConfirmDialog } from '../components/ConfirmDialog'
import { recordWalkthroughEvent } from '../lib/walkthrough'
import { downloadTextFile } from '../lib/download'
import { applyCheckedRepairs, detectRepairConflicts, effectiveSelection, unresolvedConflicts } from '../lib/repairConflicts'
import { useRepairPlan } from '../hooks/use-repair-plan'
import { type AppliedRepair, type RepairFix, type RepairPlan, type RepairRiskLevel, type SkippedRepair } from '../lib/repairEngine'
import { downloadCollectionJson } from '../lib/collectionLibrary'
import { SeverityBadge } from '../components/SeverityBadge'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import { Label } from '@/components/ui/label'
import { Progress } from '@/components/ui/progress'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Separator } from '@/components/ui/separator'
import { cn } from '@/lib/utils'
import { useToast } from '@/components/ui/toaster'

type CategoryFilter = 'all' | Finding['category']
type RiskFilter = 'all' | RepairRiskLevel

interface RepairApplyResult {
  findings: Finding[]
  score: ScoreBreakdown
}

interface RepairPageProps {
  parsed: ParsedCollection
  findings: Finding[]
  score: ScoreBreakdown
  rawJson: string
  originalRawJson: string
  onApplyRepairedCollection: (rawJson: string) => Promise<RepairApplyResult>
  onResetRepairs: () => Promise<void>
  /** Present while there is a repair that has not been saved and can be taken back. */
  onUndoRepair?: () => Promise<void>
  /** The effective audit settings, so the check after repairing uses the same policy as the first scan. */
  auditOptions?: AuditOptions
}

const CATEGORY_ORDER: Finding['category'][] = ['secrets', 'variables', 'auth', 'identity', 'hygiene']
const CATEGORY_LABELS: Record<Finding['category'], string> = {
  secrets: 'Secrets',
  variables: 'Variables',
  auth: 'Auth',
  identity: 'Identity',
  hygiene: 'Hygiene',
}

function riskVariant(risk: RepairRiskLevel): 'success' | 'warning' | 'critical' | 'outline' {
  if (risk === 'low') return 'success'
  if (risk === 'medium') return 'warning'
  if (risk === 'high') return 'critical'
  return 'outline'
}

const NO_REQUESTS: ReadonlySet<string> = new Set()

function countBySeverity(findings: Finding[]): Record<Finding['severity'], number> {
  return {
    critical: findings.filter((finding) => finding.severity === 'critical').length,
    warning: findings.filter((finding) => finding.severity === 'warning').length,
    info: findings.filter((finding) => finding.severity === 'info').length,
  }
}

function scoreTone(score: number): string {
  if (score >= 90) return 'text-[hsl(var(--success-text))]'
  if (score >= 55) return 'text-[hsl(var(--warning-text))]'
  return 'text-destructive-text'
}

function FixRow({
  fix,
  selected,
  onToggle,
  excluded,
  onToggleRequest,
}: {
  fix: RepairFix
  selected: boolean
  onToggle: (checked: boolean) => void
  excluded: ReadonlySet<string>
  onToggleRequest: (requestId: string, include: boolean) => void
}) {
  const isManual = fix.status === 'manual'

  return (
    <div className="grid gap-4 px-4 py-4 sm:grid-cols-[auto_minmax(0,1fr)] sm:px-5">
      <Checkbox
        className="mt-1"
        checked={!isManual && selected}
        disabled={isManual}
        onCheckedChange={(checked) => onToggle(checked === true)}
        aria-label={`Select ${fix.title}`}
      />
      <div className="min-w-0 space-y-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-sm font-semibold leading-6">{fix.title}</h3>
              {isManual ? (
                <Badge variant="outline" className="text-[10px] uppercase">
                  Manual review
                </Badge>
              ) : null}
              <Badge variant={riskVariant(fix.risk)} className="text-[10px] uppercase">
                {fix.risk} risk
              </Badge>
              <SeverityBadge severity={fix.findingSeverity} />
            </div>
            <p className="mt-1 line-clamp-2 text-sm text-muted-foreground">{fix.description}</p>
          </div>
          <Badge variant="secondary" className="shrink-0 tabular-nums">
            {fix.affectedRequestCount ? `${fix.affectedRequestCount} request${fix.affectedRequestCount === 1 ? '' : 's'}` : 'collection'}
          </Badge>
        </div>

        {(fix.beforeSnippet || fix.afterSnippet) && (
          <div className="grid gap-2 lg:grid-cols-2">
            <div className="min-w-0 rounded-lg bg-muted/45 px-3 py-2">
              <p className="mb-1 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">Before</p>
              <p className="wrap-break-word text-xs text-muted-foreground">{fix.beforeSnippet || 'Not available'}</p>
            </div>
            <div className="min-w-0 rounded-lg bg-card px-3 py-2 shadow-[0_8px_22px_hsl(var(--background)/0.2)] dark:shadow-none">
              <p className="mb-1 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">After</p>
              <p className="wrap-break-word text-xs text-foreground">{fix.afterSnippet || 'Manual guidance only'}</p>
            </div>
          </div>
        )}

        {!isManual && selected && fix.affectedRequests.length > 1 && (
          <details className="rounded-lg bg-muted/30 px-3 py-2 text-xs">
            <summary className="cursor-pointer text-muted-foreground">
              Choose requests ({fix.affectedRequests.length - excluded.size} of {fix.affectedRequests.length} included)
            </summary>
            <Paged items={fix.affectedRequests} label="requests">
              {(visible) => (
                <ul className="mt-2 max-h-48 space-y-1 overflow-auto">
                  {visible.map((target) => (
                    <li key={target.requestId} className="flex items-center gap-2">
                      <Checkbox
                        checked={!excluded.has(target.requestId)}
                        onCheckedChange={(checked) => onToggleRequest(target.requestId, checked === true)}
                        aria-label={`Include ${target.requestName} in ${fix.title}`}
                      />
                      <span className="truncate">{target.requestName}</span>
                    </li>
                  ))}
                </ul>
              )}
            </Paged>
          </details>
        )}

        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span className="uppercase">{fix.category}</span>
          <span className="text-muted-foreground/40">/</span>
          <span className="truncate">Finding: {fix.findingTitle}</span>
        </div>
      </div>
    </div>
  )
}

/** Parsing and plan generation run in a worker, so the page stays responsive while a large collection is previewed. */
export function RepairPage(props: RepairPageProps) {
  const state = useRepairPlan(props.rawJson, props.findings, props.parsed)
  // The workspace holds the result of the last repair and its announcement, so it is not unmounted while the next plan
  // is prepared.
  const plan = state.status === 'ready' ? state.plan : state.status === 'preparing' ? state.previous : undefined
  if (plan) return <RepairWorkspace {...props} plan={plan} preparing={state.status === 'preparing'} />
  return (
    <div className="px-4 py-10 text-sm text-muted-foreground" role="status" aria-live="polite">
      {state.status === 'failed' ? `The repair preview could not be prepared: ${state.message}` : 'Preparing the repair preview...'}
    </div>
  )
}

function RepairWorkspace({
  parsed,
  findings,
  score,
  rawJson,
  originalRawJson,
  onApplyRepairedCollection,
  onResetRepairs,
  onUndoRepair,
  auditOptions,
  plan,
  preparing,
}: RepairPageProps & { plan: RepairPlan; preparing: boolean }) {
  const { notify } = useToast()
  const [selected, setSelected] = useState<Set<string>>(() => new Set(plan.defaultSelectedFixIds))
  const [excluded, setExcluded] = useState<Map<string, Set<string>>>(() => new Map())
  const [categoryFilter, setCategoryFilter] = useState<CategoryFilter>('all')
  const [riskFilter, setRiskFilter] = useState<RiskFilter>('all')
  const [applying, setApplying] = useState(false)
  const [confirmReset, setConfirmReset] = useState(false)
  /** Spoken to screen readers after an action that changes the collection; sighted users see the result on the page. */
  const [announcement, setAnnouncement] = useState('')
  const [lastRun, setLastRun] = useState<{
    applied: AppliedRepair[]
    skipped: SkippedRepair[]
    beforeScore: number
    afterScore: number
    verification: RepairVerification
  } | null>(null)

  useEffect(() => {
    setSelected(new Set(plan.defaultSelectedFixIds))
    setExcluded(new Map())
    setResolutions(new Map())
  }, [plan.defaultSelectedFixIds])

  const selectedFixes = plan.fixes.filter((fix) => selected.has(fix.id) && fix.status === 'auto')
  const simulation = useMemo(() => simulateRepair(findings, plan.fixes, selected, excluded), [findings, plan.fixes, selected, excluded])
  const estimatedFindings = simulation.remaining
  const estimatedScore = calculateScore(parsed, estimatedFindings, getActiveScoreWeights())
  const beforeCounts = countBySeverity(findings)
  const estimatedCounts = countBySeverity(estimatedFindings)
  const hasRepairsApplied = rawJson !== originalRawJson

  const filteredFixes = plan.fixes.filter((fix) => {
    if (categoryFilter !== 'all' && fix.category !== categoryFilter) return false
    if (riskFilter !== 'all' && fix.risk !== riskFilter) return false
    return true
  })

  const grouped = CATEGORY_ORDER.map((category) => ({
    category,
    fixes: filteredFixes.filter((fix) => fix.category === category),
  })).filter((group) => group.fixes.length > 0)

  const [resolutions, setResolutions] = useState<Map<string, string>>(() => new Map())
  const conflicts = useMemo(
    () => (selected.size > 1 ? detectRepairConflicts(JSON.parse(rawJson) as unknown, plan, [...selected], excluded) : []),
    [rawJson, plan, selected, excluded]
  )
  const openConflicts = unresolvedConflicts(conflicts, resolutions)
  const [showDiff, setShowDiff] = useState(false)
  const diff = useMemo(
    () =>
      showDiff
        ? buildRepairDiff(
            JSON.parse(rawJson) as unknown,
            plan,
            effectiveSelection([...selected], conflicts, resolutions),
            excluded,
            (parsed.environments ?? []).map((environment) => environment.name)
          )
        : null,
    [showDiff, rawJson, plan, selected, excluded, parsed.environments, conflicts, resolutions]
  )

  const toggleRequest = (fixId: string, requestId: string, include: boolean) => {
    setExcluded((current) => {
      const next = new Map(current)
      const out = new Set(next.get(fixId) ?? [])
      if (include) out.delete(requestId)
      else out.add(requestId)
      if (out.size) next.set(fixId, out)
      else next.delete(fixId)
      return next
    })
  }

  const toggleFix = (fixId: string, checked: boolean) => {
    setSelected((current) => {
      const next = new Set(current)
      if (checked) next.add(fixId)
      else next.delete(fixId)
      return next
    })
  }

  const selectSafeFixes = () => {
    setSelected(new Set(plan.fixes.filter((fix) => fix.status === 'auto' && fix.selectedByDefault).map((fix) => fix.id)))
  }

  const clearSelection = () => setSelected(new Set())

  const handleApply = async () => {
    setApplying(true)
    try {
      const result = applyCheckedRepairs(JSON.parse(rawJson) as unknown, plan, [...selected], { excluded, resolutions })
      if (result.invariants.violations.length > 0)
        notify({
          variant: 'error',
          title: 'Repair changed more than it declares',
          description: `${result.invariants.violations[0]}${result.invariants.violations.length > 1 ? ` (and ${result.invariants.violations.length - 1} more)` : ''}`,
        })
      if (result.invariants.unsupportedFormat)
        notify({ variant: 'error', title: 'Collection format is not fully supported', description: result.invariants.unsupportedFormat })
      const nextRawJson = JSON.stringify(result.fixedJson, null, 2)
      const next = await onApplyRepairedCollection(nextRawJson)
      setAnnouncement(
        `Applied ${result.applied.length} fix group${result.applied.length === 1 ? '' : 's'}. Score is now ${next.score.total} out of 100.`
      )
      setLastRun({
        applied: result.applied,
        skipped: result.skipped,
        beforeScore: score.total,
        afterScore: next.score.total,
        verification: verifyRepairedCollection({
          before: JSON.parse(rawJson) as unknown,
          after: result.fixedJson,
          beforeFindings: findings,
          audit: auditOptions ?? {},
          plan,
          selectedFixIds: result.selection,
          skipped: result.skipped,
        }),
      })
    } catch (error) {
      console.error(error)
      notify({ variant: 'error', title: 'Repairs could not be applied', description: error instanceof Error ? error.message : undefined })
    } finally {
      setApplying(false)
    }
  }

  const handleExport = () => {
    downloadCollectionJson(`${parsed.name}-repaired`, rawJson)
    recordWalkthroughEvent('download')
    setAnnouncement('Repaired collection downloaded. The original file is unchanged.')
  }

  const handleReset = async () => {
    await onResetRepairs()
    setLastRun(null)
    setAnnouncement('All repairs were discarded. The collection is back to the original.')
  }

  return (
    <div className="flex flex-col gap-5">
      <p className="sr-only" role="status" aria-live="polite" data-testid="repair-announcement">
        {announcement}
      </p>
      <ConfirmDialog
        open={confirmReset}
        onOpenChange={setConfirmReset}
        title="Discard all repairs?"
        description="Every repair applied in this session is removed and the collection goes back to the file you imported. The original file on disk is never changed."
        confirmLabel="Discard repairs"
        onConfirm={() => void handleReset()}
      />
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Repair Center</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Review safe collection fixes, apply only what you choose, then export the repaired JSON.
        </p>
      </div>

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <StatCard
          icon={Wrench}
          label="Available fixes"
          value={plan.autoFixCount}
          subtext="Auto-fixable repairs"
          details={[
            { label: 'Manual items', value: plan.manualCount },
            { label: 'Total suggestions', value: plan.fixes.length },
          ]}
          gradient="blue"
        />
        <StatCard
          icon={BadgeCheck}
          label="Selected fixes"
          value={selectedFixes.length}
          subtext="Ready to apply"
          details={[
            { label: 'Default safe fixes', value: plan.defaultSelectedFixIds.length },
            { label: 'Filtered items', value: filteredFixes.length },
          ]}
          gradient="green"
        />
        <StatCard
          icon={SlidersHorizontal}
          label="Manual items"
          value={plan.manualCount}
          subtext="Guidance only"
          details={[
            { label: 'Categories shown', value: grouped.length },
            { label: 'Applied before', value: lastRun?.applied.length ?? 0 },
          ]}
          gradient="violet"
        />
        <StatCard
          icon={Wand2}
          label="Estimated score"
          value={`${estimatedScore.total}/100`}
          subtext={`Current score ${score.total}/100`}
          details={[
            { label: 'Critical', value: `${beforeCounts.critical} -> ${estimatedCounts.critical}` },
            { label: 'Warnings', value: `${beforeCounts.warning} -> ${estimatedCounts.warning}` },
          ]}
          gradient={estimatedScore.total >= 90 ? 'green' : estimatedScore.total >= 55 ? 'amber' : 'rose'}
        />
      </div>

      <Card>
        <CardContent className="flex flex-wrap gap-2 p-4 lg:justify-end lg:p-5">
          <Button
            className="gap-2 bg-foreground text-background hover:bg-foreground/90 hover:text-background"
            disabled={selectedFixes.length === 0 || applying || preparing || openConflicts.length > 0}
            onClick={() => void handleApply()}
          >
            <Wand2 className="h-4 w-4" weight="fill" />
            {applying ? 'Applying...' : 'Apply selected'}
          </Button>
          <Button variant="secondary" className="gap-2" disabled={!hasRepairsApplied && !lastRun} onClick={handleExport}>
            <Download className="h-4 w-4" weight="fill" />
            Export repaired
          </Button>
          {onUndoRepair && (
            <Button
              variant="secondary"
              className="gap-2"
              onClick={() =>
                void onUndoRepair()
                  .then(() => {
                    setLastRun(null)
                    setAnnouncement('Last repair undone.')
                  })
                  .catch((error: unknown) =>
                    notify({ variant: 'error', title: 'Undo failed', description: error instanceof Error ? error.message : undefined })
                  )
              }
            >
              <RotateCcw className="h-4 w-4" />
              Undo last repair
            </Button>
          )}
          <Button variant="secondary" className="gap-2" disabled={!hasRepairsApplied && !lastRun} onClick={() => setConfirmReset(true)}>
            <RotateCcw className="h-4 w-4" weight="fill" />
            Reset repairs
          </Button>
        </CardContent>
      </Card>

      <div className="grid gap-5 xl:grid-cols-[minmax(0,1fr)_320px]">
        <div className="space-y-4">
          <Card>
            <CardHeader className="pb-3">
              <div className="flex items-center gap-2">
                <SlidersHorizontal className="h-4 w-4 text-muted-foreground" weight="fill" />
                <CardTitle className="text-base">Selection controls</CardTitle>
              </div>
              <CardDescription>Choose fixes deliberately; manual guidance stays visible but disabled.</CardDescription>
            </CardHeader>
            <CardContent className="flex flex-wrap items-end gap-3">
              <Button variant="secondary" size="sm" className="gap-2" onClick={selectSafeFixes}>
                <BadgeCheck className="h-4 w-4" weight="fill" />
                Select all safe fixes
              </Button>
              <Button variant="ghost" size="sm" onClick={clearSelection}>
                Clear selection
              </Button>
              <div className="ml-0 grid w-full gap-2 sm:w-40 lg:ml-auto">
                <Label htmlFor="repair-category" className="text-xs">
                  Category
                </Label>
                <Select value={categoryFilter} onValueChange={(value) => setCategoryFilter(value as CategoryFilter)}>
                  <SelectTrigger id="repair-category" className="h-9">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">All categories</SelectItem>
                    {CATEGORY_ORDER.map((category) => (
                      <SelectItem key={category} value={category}>
                        {CATEGORY_LABELS[category]}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="grid w-full gap-2 sm:w-36">
                <Label htmlFor="repair-risk" className="text-xs">
                  Risk
                </Label>
                <Select value={riskFilter} onValueChange={(value) => setRiskFilter(value as RiskFilter)}>
                  <SelectTrigger id="repair-risk" className="h-9">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">All risk</SelectItem>
                    <SelectItem value="low">Low</SelectItem>
                    <SelectItem value="medium">Medium</SelectItem>
                    <SelectItem value="high">High</SelectItem>
                    <SelectItem value="manual">Manual</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </CardContent>
          </Card>

          <Card className="overflow-hidden">
            <CardHeader>
              <CardTitle className="text-base">Fix list</CardTitle>
              <CardDescription>
                {filteredFixes.length} repair item{filteredFixes.length === 1 ? '' : 's'} shown
              </CardDescription>
            </CardHeader>
            <CardContent className="p-0">
              {grouped.length === 0 ? (
                <div className="flex flex-col items-center justify-center gap-3 px-5 py-16 text-center">
                  <div className="flex h-12 w-12 items-center justify-center rounded-full bg-[hsl(var(--success))]/10 text-[hsl(var(--success-text))]">
                    <Wrench className="h-6 w-6" weight="fill" />
                  </div>
                  <p className="text-sm font-medium">No repairs match this view</p>
                  <p className="max-w-sm text-sm text-muted-foreground">
                    Adjust filters or review the Security page for remaining guidance.
                  </p>
                </div>
              ) : (
                grouped.map((group) => (
                  <section key={group.category}>
                    <div className="flex items-center justify-between bg-muted/35 px-5 py-3">
                      <h2 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                        {CATEGORY_LABELS[group.category]}
                      </h2>
                      <Badge variant="secondary" className="tabular-nums">
                        {group.fixes.length}
                      </Badge>
                    </div>
                    {group.fixes.map((fix) => (
                      <FixRow
                        key={fix.id}
                        fix={fix}
                        selected={selected.has(fix.id)}
                        onToggle={(checked) => toggleFix(fix.id, checked)}
                        excluded={excluded.get(fix.id) ?? NO_REQUESTS}
                        onToggleRequest={(requestId, include) => toggleRequest(fix.id, requestId, include)}
                      />
                    ))}
                  </section>
                ))
              )}
            </CardContent>
          </Card>
        </div>

        <Card className="h-fit">
          <CardHeader>
            <CardTitle className="text-base">Impact preview</CardTitle>
            <CardDescription>No changes are made until you apply selected fixes.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-5">
            <div>
              <div className="mb-2 flex items-center justify-between text-sm">
                <span className="text-muted-foreground">Before score</span>
                <span className="font-semibold tabular-nums">{score.total}/100</span>
              </div>
              <Progress value={score.total} className="h-2" aria-label="Score before repairs" />
            </div>
            <div>
              <div className="mb-2 flex items-center justify-between text-sm">
                <span className="text-muted-foreground">Estimated after</span>
                <span className={cn('font-semibold tabular-nums', scoreTone(estimatedScore.total))}>{estimatedScore.total}/100</span>
              </div>
              <Progress value={estimatedScore.total} className="h-2" aria-label="Estimated score after repairs" />
            </div>

            <Separator />

            <div className="grid grid-cols-3 gap-2 text-center">
              {(['critical', 'warning', 'info'] as const).map((severity) => (
                <div key={severity} className="rounded-lg bg-muted/35 px-2 py-2">
                  <p className="text-[10px] uppercase text-muted-foreground">{severity}</p>
                  <p className="mt-1 text-sm tabular-nums">
                    {beforeCounts[severity]} {'->'} {estimatedCounts[severity]}
                  </p>
                </div>
              ))}
            </div>
            {selectedFixes.length > 0 && (
              <div className="space-y-1 text-xs text-muted-foreground" data-testid="repair-estimate-notes">
                {simulation.partial.map((item) => (
                  <p key={item.findingId}>
                    {item.findingId}: {item.fixed} fixed, {item.remaining} request{item.remaining === 1 ? '' : 's'} still affected.
                  </p>
                ))}
                {simulation.uncertain.length > 0 && (
                  <p>Estimate assumes the fix for {simulation.uncertain.join(', ')} clears every request it was raised for.</p>
                )}
                <p>The estimate cannot know which fixes will be skipped; the re-analysis after applying is the result that counts.</p>
              </div>
            )}

            {conflicts.length > 0 && (
              <div className="space-y-2 rounded-lg border border-border px-3 py-2 text-xs" role="alert" data-testid="repair-conflicts">
                <p className="font-medium">
                  {openConflicts.length > 0
                    ? `${openConflicts.length} conflict${openConflicts.length === 1 ? '' : 's'} need a choice before applying`
                    : 'All conflicts resolved'}
                </p>
                {conflicts.map((conflict) => (
                  <div key={conflict.id} className="space-y-1">
                    <p className="text-muted-foreground">{conflict.reason}</p>
                    <div className="flex flex-wrap gap-2">
                      {conflict.fixIds.map((fixId) => (
                        <Button
                          key={fixId}
                          size="sm"
                          variant={resolutions.get(conflict.id) === fixId ? 'default' : 'outline'}
                          onClick={() => setResolutions((current) => new Map(current).set(conflict.id, fixId))}
                        >
                          Keep {plan.fixes.find((fix) => fix.id === fixId)?.title ?? fixId}
                        </Button>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            )}

            <div className="space-y-2">
              <Button
                variant="outline"
                size="sm"
                className="w-full"
                onClick={() => setShowDiff((value) => !value)}
                aria-expanded={showDiff}
              >
                {showDiff ? 'Hide field changes' : 'Review field changes'}
              </Button>
              {diff && (
                <div className="space-y-2 text-xs" data-testid="repair-diff">
                  <p className="text-muted-foreground">
                    {diff.entries.length} changed field{diff.entries.length === 1 ? '' : 's'}
                    {diff.truncated ? ' (list truncated)' : ''}. Literal values are shown by length only.
                  </p>
                  <div className="max-h-72 overflow-auto rounded-lg bg-muted/30 p-2 font-mono">
                    {diff.entries.map((entry, index) => (
                      <div key={`${entry.fixId}-${entry.pointer}-${index}`} className="py-0.5">
                        <span className="uppercase text-muted-foreground">{entry.operation}</span> {entry.pointer}
                        {entry.before !== undefined ? <span className="text-muted-foreground"> {entry.before}</span> : null}
                        {entry.after !== undefined ? (
                          <span>
                            {' '}
                            {'->'} {entry.after}
                          </span>
                        ) : null}
                      </div>
                    ))}
                  </div>
                  <div className="flex gap-2">
                    <Button variant="outline" size="sm" onClick={() => void navigator.clipboard?.writeText(repairDiffReport(diff))}>
                      Copy
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => downloadTextFile(`${parsed.name}-repair-preview.txt`, repairDiffReport(diff))}
                    >
                      Download
                    </Button>
                  </div>
                </div>
              )}
            </div>

            {lastRun && (
              <>
                <Separator />
                <div className="space-y-3">
                  <div className="rounded-lg bg-[hsl(var(--success)/0.08)] px-3 py-2">
                    <p className="text-xs font-medium text-[hsl(var(--success-text))]">
                      Applied {lastRun.applied.length} fix group{lastRun.applied.length === 1 ? '' : 's'}
                    </p>
                    <p className="mt-1 text-xs text-muted-foreground">
                      Actual score moved from {lastRun.beforeScore}/100 to {lastRun.afterScore}/100 after re-analysis.
                    </p>
                  </div>
                  <div className="rounded-lg bg-muted/30 px-3 py-2 text-xs" data-testid="repair-verification">
                    <p className="font-medium">
                      {lastRun.verification.verdict === 'verified'
                        ? 'Verified: nothing remains and nothing was introduced'
                        : lastRun.verification.verdict === 'incomplete'
                          ? 'Not fully verified'
                          : 'Verification failed'}
                    </p>
                    <p className="mt-1 text-muted-foreground">
                      {lastRun.verification.fixed.length} fixed, {lastRun.verification.remaining.length} remaining,{' '}
                      {lastRun.verification.introduced.length} introduced, {lastRun.verification.unverified.length} unverified.
                    </p>
                    {lastRun.verification.reasons.map((reason) => (
                      <p key={reason} className="text-muted-foreground">
                        {reason}
                      </p>
                    ))}
                    {lastRun.verification.residual.slice(0, 5).map((item) => (
                      <p key={item.pointer} className="font-mono text-muted-foreground">
                        {item.pointer} ({item.reason}, {item.length} characters)
                      </p>
                    ))}
                  </div>
                  {lastRun.applied.slice(0, 3).map((item) => (
                    <p key={item.fixId} className="text-xs text-muted-foreground">
                      {item.summary}
                    </p>
                  ))}
                  {lastRun.skipped.length > 0 && (
                    <p className="text-xs text-muted-foreground">
                      {lastRun.skipped.length} selected target{lastRun.skipped.length === 1 ? '' : 's'} skipped because no safe patch was
                      available.
                    </p>
                  )}
                </div>
              </>
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  )
}
