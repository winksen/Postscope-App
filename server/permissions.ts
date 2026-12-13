import { recordAudit } from './auditLog'
import type { Actor } from './identity'
import { ProjectError, loadedProjectCount, roleIn, type ProjectRole } from './projectStore'

/**
 * One place that decides what a role may do. Every operation on project data names an action here, and an action
 * that is not listed for a role is refused: there is no implicit allow. Organization administrators manage projects
 * but get no access to a project's data without a membership.
 *
 * | Action              | viewer | contributor | reviewer | admin |
 * |---------------------|--------|-------------|----------|-------|
 * | project.read        | yes    | yes         | yes      | yes   |
 * | collection.list     | yes    | yes         | yes      | yes   |
 * | collection.read     | yes    | yes         | yes      | yes   |
 * | collection.export   | yes    | yes         | yes      | yes   |
 * | policy.read         | yes    | yes         | yes      | yes   |
 * | collection.upload   |        | yes         | yes      | yes   |
 * | collection.delete   |        |             |          | yes   |
 * | exception.decide    |        |             | yes      | yes   |
 * | policy.write        |        |             |          | yes   |
 * | membership.read     |        |             |          | yes   |
 * | membership.write    |        |             |          | yes   |
 */
export const ACTIONS = [
  'project.read',
  'collection.list',
  'collection.read',
  'collection.export',
  'collection.upload',
  'collection.delete',
  'policy.read',
  'policy.write',
  'exception.decide',
  'membership.read',
  'membership.write',
] as const
export type Action = (typeof ACTIONS)[number]

const VIEW: Action[] = ['project.read', 'collection.list', 'collection.read', 'collection.export', 'policy.read']
const CONTRIBUTE: Action[] = [...VIEW, 'collection.upload']
const REVIEW: Action[] = [...CONTRIBUTE, 'exception.decide']

export const PERMISSION_MATRIX: Record<ProjectRole, readonly Action[]> = {
  viewer: VIEW,
  contributor: CONTRIBUTE,
  reviewer: REVIEW,
  admin: ACTIONS,
}

export function can(role: ProjectRole | null, action: Action): boolean {
  return role !== null && (PERMISSION_MATRIX[role] as readonly string[]).includes(action)
}

/**
 * Resolves the actor's role in the project and checks the action. A person who is not a member gets 404 (the project
 * is not revealed); a member whose role lacks the action gets 403.
 */
export async function authorize(actor: Actor, projectId: string | null, action: Action): Promise<ProjectRole> {
  if (!projectId) throw new ProjectError(400, 'A project is required.')
  const role = await roleIn(actor, projectId)
  // A refusal stays a refusal when it cannot be recorded; the failure is logged by the audit writer.
  if (!role || !can(role, action))
    await recordAudit({ action: 'denied', id: projectId.slice(0, 64), target: action, actor: actor.id, user: actor.subject, ip: '' }).catch(
      () => undefined
    )
  if (!role) throw new ProjectError(404, 'Project not found')
  if (!can(role, action)) throw new ProjectError(403, 'Your role in this project does not allow this action.')
  return role
}

/** True once at least one project exists; before that the library keeps working as it did without projects. */
export async function projectsInUse(): Promise<boolean> {
  return (await loadedProjectCount()) > 0
}
