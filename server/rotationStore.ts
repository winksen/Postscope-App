import { randomUUID } from 'node:crypto'
import {
  isCredentialRule,
  rotationGuidance,
  validateRotationInput,
  type RotationGuidance,
  type RotationState,
} from '../src/lib/rotationGuide'
import { ProjectError, metadataDatabase } from './projectStore'

export interface RotationRecord {
  id: string
  workflowId: string
  state: RotationState
  note?: string
  reference?: string
  recordedBy: string
  at: number
}

interface Row {
  id: string
  workflow_id: string
  state: string
  note: string | null
  reference: string | null
  recorded_by: string
  created_at: number
}

const toRecord = (row: Row): RotationRecord => ({
  id: row.id,
  workflowId: row.workflow_id,
  state: row.state as RotationState,
  ...(row.note ? { note: row.note } : {}),
  ...(row.reference ? { reference: row.reference } : {}),
  recordedBy: row.recorded_by,
  at: row.created_at,
})

/**
 * Records that a person acknowledged or completed the rotation of an exposed credential. It never changes the finding's
 * status: only a later scan that no longer finds the value can resolve it. The record holds no credential, and text that
 * looks like one is refused.
 */
export function recordRotation(
  projectId: string,
  workflowId: string,
  input: unknown,
  by: string,
  now: number = Date.now()
): RotationRecord {
  const valid = validateRotationInput(input)
  if ('problem' in valid) throw new ProjectError(400, valid.problem)
  const id = randomUUID()
  metadataDatabase().transaction((tx) => {
    const occurrence = tx.get<{ rule_id: string; collection_id: string }>(
      'SELECT rule_id, collection_id FROM finding_occurrences WHERE workflow_id = ? AND project_id = ?',
      workflowId,
      projectId
    )
    if (!occurrence) throw new ProjectError(404, 'Occurrence not found')
    if (!isCredentialRule(occurrence.rule_id))
      throw new ProjectError(400, 'Only a finding about an exposed credential has a rotation record.')
    tx.run(
      'INSERT INTO rotation_records (id, project_id, collection_id, workflow_id, state, note, reference, recorded_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      id,
      projectId,
      occurrence.collection_id,
      workflowId,
      valid.state,
      valid.note ?? null,
      valid.reference ?? null,
      by,
      now
    )
  })
  return {
    id,
    workflowId,
    state: valid.state,
    ...(valid.note ? { note: valid.note } : {}),
    ...(valid.reference ? { reference: valid.reference } : {}),
    recordedBy: by,
    at: now,
  }
}

/** Every record of the project, newest first, optionally for one occurrence. */
export function listRotations(projectId: string, workflowId?: string): RotationRecord[] {
  return metadataDatabase()
    .transaction((tx) =>
      workflowId
        ? tx.all<Row>(
            'SELECT * FROM rotation_records WHERE project_id = ? AND workflow_id = ? ORDER BY created_at DESC, id LIMIT 200',
            projectId,
            workflowId
          )
        : tx.all<Row>('SELECT * FROM rotation_records WHERE project_id = ? ORDER BY created_at DESC, id LIMIT 1000', projectId)
    )
    .map(toRecord)
}

/** The newest state per occurrence. */
export function latestRotationStates(projectId: string): Map<string, RotationState> {
  const latest = new Map<string, RotationState>()
  for (const record of [...listRotations(projectId)].reverse()) latest.set(record.workflowId, record.state)
  return latest
}

/** Guidance for one stored occurrence of this project. */
export function guidanceFor(projectId: string, workflowId: string): RotationGuidance | null {
  const row = metadataDatabase().transaction((tx) =>
    tx.get<{ rule_id: string; location: string | null }>(
      'SELECT rule_id, location FROM finding_occurrences WHERE workflow_id = ? AND project_id = ?',
      workflowId,
      projectId
    )
  )
  if (!row) throw new ProjectError(404, 'Occurrence not found')
  return rotationGuidance(row.rule_id, row.location ?? undefined)
}
