import { openField, sealField } from './fieldCrypto'
import { randomUUID } from 'node:crypto'
import { NOTE_KINDS, NoteError, parseReference, sanitizeLabel, sanitizeNote, type NoteKind } from '../src/lib/remediationNote'
import { ProjectError, metadataDatabase } from './projectStore'

export interface FindingNote {
  id: string
  kind: NoteKind
  text?: string
  url?: string
  label?: string
  /** Credential-shaped fragments that were replaced before saving. */
  redacted: number
  /** A query string or fragment was dropped from the link. */
  strippedLink?: boolean
  author: string
  createdAt: number
}

interface Row {
  id: string
  kind: string
  body: string | null
  url: string | null
  label: string | null
  redacted: number
  author: string
  created_at: number
}

const MAX_NOTES_PER_FINDING = 50

const toNote = (row: Row): FindingNote => ({
  id: row.id,
  kind: row.kind as NoteKind,
  ...(row.body ? { text: openField(row.body, 'finding_notes.body', row.id) } : {}),
  ...(row.url ? { url: openField(row.url, 'finding_notes.url', row.id) } : {}),
  ...(row.label ? { label: row.label } : {}),
  redacted: row.redacted,
  author: row.author,
  createdAt: row.created_at,
})

function ownedWorkflow(
  tx: Parameters<Parameters<ReturnType<typeof metadataDatabase>['transaction']>[0]>[0],
  projectId: string,
  recordId: string,
  workflow: string
): void {
  const own = tx.get<{ collection_id: string }>('SELECT collection_id FROM revisions WHERE id = ? AND project_id = ?', recordId, projectId)
  if (!own) throw new ProjectError(404, 'Collection not found')
  if (
    !tx.get(
      'SELECT 1 AS present FROM finding_occurrences WHERE workflow_id = ? AND project_id = ? AND collection_id = ?',
      workflow,
      projectId,
      own.collection_id
    )
  )
    throw new ProjectError(404, 'Occurrence not found')
}

export function listNotes(projectId: string, recordId: string, workflow: string): FindingNote[] {
  return metadataDatabase().transaction((tx) => {
    ownedWorkflow(tx, projectId, recordId, workflow)
    return tx
      .all<Row>('SELECT * FROM finding_notes WHERE workflow_id = ? AND removed_at IS NULL ORDER BY created_at, id', workflow)
      .map(toNote)
  })
}

export function addNote(
  projectId: string,
  recordId: string,
  workflow: string,
  input: { kind?: unknown; text?: unknown; url?: unknown; label?: unknown },
  author: string
): FindingNote {
  const kind = input.kind === undefined ? 'note' : input.kind
  if (!(NOTE_KINDS as readonly unknown[]).includes(kind)) throw new ProjectError(400, `kind must be one of ${NOTE_KINDS.join(', ')}.`)
  let text: string | undefined
  let redacted = 0
  let url: string | undefined
  let stripped = false
  let label: string | undefined
  try {
    if (kind === 'reference') {
      const ref = parseReference(input.url)
      url = ref.url
      stripped = ref.stripped
      label = sanitizeLabel(input.label)
    } else {
      const clean = sanitizeNote(input.text)
      text = clean.text
      redacted = clean.redacted
    }
  } catch (error) {
    if (error instanceof NoteError) throw new ProjectError(400, error.message)
    throw error
  }
  return metadataDatabase().transaction((tx) => {
    ownedWorkflow(tx, projectId, recordId, workflow)
    if (
      (tx.get<{ n: number }>('SELECT COUNT(*) AS n FROM finding_notes WHERE workflow_id = ? AND removed_at IS NULL', workflow)?.n ?? 0) >=
      MAX_NOTES_PER_FINDING
    )
      throw new ProjectError(400, 'This finding has too many notes.')
    const id = randomUUID()
    const now = Date.now()
    tx.run(
      'INSERT INTO finding_notes (id, workflow_id, kind, body, url, label, redacted, author, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      id,
      workflow,
      kind as string,
      text ? sealField(text, 'finding_notes.body', id) : null,
      url ? sealField(url, 'finding_notes.url', id) : null,
      label ?? null,
      redacted,
      author,
      now
    )
    return {
      ...toNote({
        id,
        kind: kind as string,
        body: text ?? null,
        url: url ?? null,
        label: label ?? null,
        redacted,
        author,
        created_at: now,
      }),
      ...(stripped ? { strippedLink: true } : {}),
    }
  })
}

/** Removes a note. Its author or an administrator may; the row is kept with who removed it. */
export function removeNote(projectId: string, recordId: string, workflow: string, noteId: string, by: string, isAdmin: boolean): void {
  metadataDatabase().transaction((tx) => {
    ownedWorkflow(tx, projectId, recordId, workflow)
    const row = tx.get<Row>('SELECT * FROM finding_notes WHERE id = ? AND workflow_id = ? AND removed_at IS NULL', noteId, workflow)
    if (!row) throw new ProjectError(404, 'Note not found')
    if (row.author !== by && !isAdmin) throw new ProjectError(403, 'Only the author or an administrator can remove a note.')
    tx.run('UPDATE finding_notes SET removed_at = ?, removed_by = ? WHERE id = ?', Date.now(), by, noteId)
  })
}
