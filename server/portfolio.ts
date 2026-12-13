/**
 * A view across the projects a person belongs to. The scope is decided here, before anything is counted: only projects
 * with a membership are read, so totals cannot reveal another project. Organization administrators get no extra data.
 */
import type { Actor } from './identity'
import { metadataDatabase, projectsFor } from './projectStore'

export const DEFAULT_STALE_DAYS = 30
const DAY = 86_400_000
const MAX_EXAMPLES = 20

export async function portfolio(actor: Actor, staleDays: number = DEFAULT_STALE_DAYS, now: number = Date.now()) {
  const mine = (await projectsFor(actor)).filter((entry) => entry.role !== null)
  const today = new Date(now).toISOString().slice(0, 10)
  const projects = mine.map(({ project, role }) => {
    const { scans, occurrences } = metadataDatabase().transaction((tx) => ({
      scans: tx.all<{ id: string; summary: string; received_at: number }>(
        'SELECT id, summary, received_at FROM ci_scans WHERE project_id = ? ORDER BY received_at DESC, id',
        project.id
      ),
      occurrences: tx.all<{
        workflow_id: string
        collection_id: string
        owner_type: string | null
        owner_ref: string | null
        due_date: string | null
      }>(
        "SELECT workflow_id, collection_id, owner_type, owner_ref, due_date FROM finding_occurrences WHERE project_id = ? AND present = 1 AND alias_of IS NULL AND status IN ('open', 'in_progress') ORDER BY due_date, workflow_id",
        project.id
      ),
    }))
    // The newest scan of each collection that reported to this project.
    const services = new Map<string, { collection: string; scanId: string; receivedAt: number; complete: boolean; stale: boolean }>()
    for (const scan of scans) {
      const summary = JSON.parse(scan.summary) as { collection: { name: string }; analysis: string }
      if (!services.has(summary.collection.name))
        services.set(summary.collection.name, {
          collection: summary.collection.name,
          scanId: scan.id,
          receivedAt: scan.received_at,
          complete: summary.analysis === 'complete',
          stale: now - scan.received_at > staleDays * DAY,
        })
    }
    const overdue = occurrences.filter((row) => row.due_date !== null && row.due_date < today)
    return {
      id: project.id,
      name: project.name,
      role,
      services: [...services.values()],
      open: occurrences.length,
      unowned: occurrences.filter((row) => !row.owner_ref).length,
      overdue: overdue.length,
      overdueItems: overdue.slice(0, MAX_EXAMPLES).map((row) => ({
        workflowId: row.workflow_id,
        collectionId: row.collection_id,
        dueDate: row.due_date,
        owner: row.owner_ref ? { type: row.owner_type, ref: row.owner_ref } : null,
      })),
    }
  })
  return {
    staleDays,
    totals: {
      projects: projects.length,
      open: projects.reduce((sum, project) => sum + project.open, 0),
      overdue: projects.reduce((sum, project) => sum + project.overdue, 0),
      unowned: projects.reduce((sum, project) => sum + project.unowned, 0),
      staleServices: projects.reduce((sum, project) => sum + project.services.filter((service) => service.stale).length, 0),
      // A project without scans is uncovered, not clean.
      projectsWithoutScans: projects.filter((project) => project.services.length === 0).length,
    },
    projects,
  }
}
