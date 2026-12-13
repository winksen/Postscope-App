import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'

/**
 * Hash-chained export of the audit log. Each event gets a sequence number and the hash of the one before it, so a
 * changed, removed or reordered line breaks the chain. `checkpoint.json` holds the count and the last hash: keep a copy
 * somewhere the server cannot write. A chain alone does not stop someone who controls this machine from rewriting the
 * whole history and computing new hashes; only a checkpoint kept elsewhere shows that.
 */
export interface Checkpoint {
  count: number
  head: string
  segments: { file: string; first: number; last: number }[]
  /** Lines already exported from each source file. */
  sources: Record<string, number>
}

const GENESIS = '0'.repeat(64)
const CHECKPOINT = 'checkpoint.json'
const link = (prev: string, seq: number, source: string, line: string) =>
  createHash('sha256').update(`${prev}\n${seq}\n${source}\n${line}`).digest('hex')

export async function readCheckpoint(file: string): Promise<Checkpoint | null> {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8')) as Checkpoint
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

/** Appends a segment with the events not exported before. Returns the new checkpoint and how many were added. */
export async function exportAudit(auditDir: string, outDir: string): Promise<{ checkpoint: Checkpoint; added: number }> {
  await fs.mkdir(outDir, { recursive: true, mode: 0o700 })
  const checkpoint = (await readCheckpoint(path.join(outDir, CHECKPOINT))) ?? { count: 0, head: GENESIS, segments: [], sources: {} }
  const names = (await fs.readdir(auditDir)).filter((name) => name.endsWith('.jsonl')).sort()
  const fresh: { source: string; line: string }[] = []
  for (const source of names) {
    const lines = (await fs.readFile(path.join(auditDir, source), 'utf8')).split('\n').filter(Boolean)
    const done = checkpoint.sources[source] ?? 0
    if (lines.length < done) throw new Error(`${source} is shorter than what was exported from it before: it has been changed.`)
    for (const line of lines.slice(done)) fresh.push({ source, line })
    checkpoint.sources[source] = lines.length
  }
  if (!fresh.length) return { checkpoint, added: 0 }
  const first = checkpoint.count + 1
  const records = fresh.map(({ source, line }) => {
    checkpoint.count += 1
    const prev = checkpoint.head
    checkpoint.head = link(prev, checkpoint.count, source, line)
    return JSON.stringify({ seq: checkpoint.count, prev, hash: checkpoint.head, source, line })
  })
  const file = `segment-${String(first).padStart(10, '0')}.jsonl`
  checkpoint.segments.push({ file, first, last: checkpoint.count })
  // `wx`: an exported segment is never overwritten.
  await fs.writeFile(path.join(outDir, file), `${records.join('\n')}\n`, { flag: 'wx', mode: 0o600 })
  await fs.writeFile(path.join(outDir, CHECKPOINT), `${JSON.stringify(checkpoint, null, 2)}\n`, { mode: 0o600 })
  return { checkpoint, added: records.length }
}

/** Problems found in an exported folder, empty when it is intact. `retained` is a checkpoint kept elsewhere. */
export async function verifyAuditExport(outDir: string, retained?: Checkpoint): Promise<string[]> {
  const checkpoint = await readCheckpoint(path.join(outDir, CHECKPOINT))
  if (!checkpoint) return ['checkpoint.json is missing.']
  let head = GENESIS
  let seq = 0
  let retainedSeen = !retained || retained.count === 0
  for (const segment of checkpoint.segments) {
    let text: string
    try {
      text = await fs.readFile(path.join(outDir, path.basename(segment.file)), 'utf8')
    } catch {
      return [`${segment.file} is missing.`]
    }
    for (const raw of text.split('\n').filter(Boolean)) {
      let record: { seq: number; prev: string; hash: string; source: string; line: string }
      try {
        record = JSON.parse(raw)
      } catch {
        return [`${segment.file} holds a line that is not JSON.`]
      }
      seq += 1
      if (record.seq !== seq || record.prev !== head || record.hash !== link(head, seq, record.source, record.line))
        return [`The chain breaks at event ${seq} in ${segment.file}: an event was changed, removed or moved.`]
      head = record.hash
      if (retained && seq === retained.count) {
        if (head !== retained.head) return [`Event ${seq} differs from the retained checkpoint: history was rewritten.`]
        retainedSeen = true
      }
    }
  }
  if (seq !== checkpoint.count || head !== checkpoint.head) return ['The segments end before the checkpoint: events are missing.']
  return retainedSeen ? [] : ['The export is shorter than the retained checkpoint: events are missing.']
}
