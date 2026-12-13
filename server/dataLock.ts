/**
 * One writer per data folder. The lock is a SQLite transaction on a file of its own, held as long as the process lives:
 * the operating system releases it when the process ends, however it ends, so there is no stale lock to judge and no
 * lock file to delete. It relies on file locking that works, which network file systems do not promise.
 */
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export const LOCK_FILE = 'writer.lock.db'

export class DataDirBusyError extends Error {
  constructor(dataDir: string) {
    super(`Another process is already writing to ${dataDir}. Stop it first: only one server or maintenance command may use a data folder.`)
    this.name = 'DataDirBusyError'
  }
}

/** Held here so that a caller that drops the release function does not let the connection be collected and closed. */
const locks = new Set<DatabaseSync>()

/** Takes the lock or throws `DataDirBusyError`. Returns the release function. */
export function lockDataDir(dataDir: string): () => void {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(path.join(dataDir, LOCK_FILE))
  try {
    db.exec('PRAGMA busy_timeout = 0')
    db.exec('BEGIN EXCLUSIVE')
  } catch (error) {
    db.close()
    if (/locked|busy/i.test((error as Error).message)) throw new DataDirBusyError(dataDir)
    throw error
  }
  locks.add(db)
  return () => {
    if (locks.delete(db)) db.close()
  }
}
