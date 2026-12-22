import { useEffect, useState } from 'react'
import type { Finding } from '../lib/auditor'
import type { ParsedCollection } from '../lib/parser'
import type { RepairPlan } from '../lib/repairEngine'
import { repairPreviewJobs } from '../lib/repairJobs'
import { isStaleJob } from '../lib/versionedJobs'

export type RepairPlanState =
  { status: 'preparing'; previous?: RepairPlan } | { status: 'ready'; plan: RepairPlan } | { status: 'failed'; message: string }

/**
 * The repair plan for the collection text and findings on screen, prepared off the UI thread. A newer input cancels the
 * older job. While a new plan is prepared the last one is kept, so the page can stay on screen.
 */
export function useRepairPlan(raw: string, findings: Finding[], parsed: ParsedCollection): RepairPlanState {
  const [state, setState] = useState<RepairPlanState>({ status: 'preparing' })
  useEffect(() => {
    let current = true
    setState((last) => ({
      status: 'preparing',
      previous: last.status === 'ready' ? last.plan : 'previous' in last ? last.previous : undefined,
    }))
    repairPreviewJobs.submit({ raw, findings, parsed }).then(
      (result) => current && setState({ status: 'ready', plan: result.plan }),
      (error: unknown) => {
        if (current && !isStaleJob(error))
          setState({ status: 'failed', message: error instanceof Error ? error.message : 'Repair preview failed' })
      }
    )
    return () => {
      current = false
      repairPreviewJobs.cancel()
    }
  }, [raw, findings, parsed])
  return state
}
