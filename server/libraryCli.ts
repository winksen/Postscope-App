/**
 * Maintenance commands for the shared library folder.
 *
 *   node dist-node/library.js status             how many records are plaintext or encrypted, and with which key
 *   node dist-node/library.js encrypt [--dry-run]  encrypt plaintext records and rewrite records sealed with an old key
 *
 * Reads the same settings as the server (LIBRARY_ENCRYPTION_KEY[_FILE], LIBRARY_ENCRYPTION_KEY_PREVIOUS[_FILE],
 * DATA_DIR, .env). Run it while the server is stopped, or restart the server afterwards so its cache is rebuilt.
 * From a clone: `npm run library:encrypt`.
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ensureAppEnv } from './loadEnv'
import { getDataDir, getAuditLogDir, getLibraryDir, getLibraryEncryption } from './runtimeConfig'
import { exportAudit, readCheckpoint, verifyAuditExport } from './auditExport'
import { BackupError, createBackup, restoreBackup, verifyBackup } from './backup'
import { libraryStatus, migrateLibrary } from './libraryMaintenance'
import { migrateLegacyLibrary } from './libraryMigration'
import { metadataDatabase, resetProjectStore } from './projectStore'
import { checkIntegrity } from './integrity'
import { resealFields } from './fieldCrypto'
import { lockDataDir } from './dataLock'
import { BUNDLE_FILES, buildSupportBundle } from './supportBundle'

const HELP = `PostScope library maintenance

Usage: library <status | encrypt | migrate | backup | verify | restore> [--dry-run]

  status     Count records by storage (plaintext, encrypted, per key)
  encrypt    Encrypt plaintext records and rewrite records sealed with an older key (--dry-run shows what would change)

  migrate    Copy a library from before projects into one project (--owner <email> [--project <name>] [--finalize]; --dry-run first).
             Backs up and verifies before anything is final; originals are only moved aside with --finalize.

  backup     Write a backup of the metadata, library records and audit trail to a new folder (--out <folder>).
             Encryption keys are never included; keep them somewhere else.
  verify     Check a backup folder: manifest, every file's hash, snapshot integrity and counts (verify <folder>).
  restore    Restore a backup into a new, empty data folder (restore <folder> --to <folder> [--dry-run]).
             Needs the same encryption keys; an existing data folder is never overwritten.

  audit-export  Append a hash-chained segment of new audit events to a folder (--out <folder>).
  audit-verify  Check such a folder (audit-verify <folder> [--checkpoint <retained checkpoint.json>]); works without the server.

  check      Compare the metadata with the record files (--quarantine moves damaged files aside; nothing is deleted).

  support-bundle  Preview a diagnostic bundle without collection content; --out <new folder> writes it.
             --exclude <file,file> leaves files out; --log <JSON log file> adds codes from it.

Exit codes: 0 done, 1 some records failed, 2 usage or configuration error.
`

export async function main(argv: string[]): Promise<number> {
  ensureAppEnv()
  const [name, ...flags] = argv
  const writes = name === 'encrypt' || name === 'migrate' || (name === 'check' && flags.includes('--quarantine'))
  if (!writes || flags.includes('--dry-run')) return run(argv)
  // These change the data folder, so the server must be stopped.
  let release: () => void
  try {
    release = lockDataDir(getDataDir())
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`)
    return 2
  }
  try {
    return await run(argv)
  } finally {
    release()
  }
}

async function run(argv: string[]): Promise<number> {
  const [command, ...rest] = argv
  if (!command || command === '-h' || command === '--help') {
    if (command) {
      process.stdout.write(HELP)
      return 0
    }
    process.stderr.write(HELP)
    return 2
  }
  ensureAppEnv()
  const dir = getLibraryDir()

  if (command === 'audit-export') {
    const out = rest[rest.indexOf('--out') + 1]
    if (!rest.includes('--out') || !out) {
      process.stderr.write(HELP)
      return 2
    }
    const { checkpoint, added } = await exportAudit(getAuditLogDir(), path.resolve(out))
    process.stdout.write(`Exported ${added} event(s); ${checkpoint.count} in total, head ${checkpoint.head}\n`)
    return 0
  }

  if (command === 'audit-verify') {
    const retainedFile = rest.includes('--checkpoint') ? rest[rest.indexOf('--checkpoint') + 1] : undefined
    const retained = retainedFile ? await readCheckpoint(path.resolve(retainedFile)) : undefined
    if (!rest[0] || rest[0].startsWith('--') || retained === null) {
      process.stderr.write(HELP)
      return 2
    }
    const problems = await verifyAuditExport(path.resolve(rest[0]), retained)
    process.stdout.write(problems.length ? `${problems.join('\n')}\n` : 'The audit export is intact.\n')
    return problems.length ? 1 : 0
  }

  if (command === 'check') {
    if (rest.some((arg) => arg !== '--quarantine')) {
      process.stderr.write(HELP)
      return 2
    }
    const state = getLibraryEncryption()
    const keys = state.enabled && 'keys' in state ? state.keys : null
    const report = await checkIntegrity(dir, keys, { quarantine: rest.includes('--quarantine') })
    for (const finding of report.findings)
      process.stdout.write(`${finding.kind} ${finding.project ?? 'library'} ${finding.id}: ${finding.detail}\n`)
    process.stdout.write(
      `${report.checked} record(s) checked, ${report.findings.length} problem(s), ${report.quarantined.length} quarantined\n`
    )
    return report.findings.length ? 1 : 0
  }

  if (command === 'support-bundle') {
    const value = (flag: string) => (rest.includes(flag) ? rest[rest.indexOf(flag) + 1] : undefined)
    const out = value('--out')
    const files = await buildSupportBundle({ exclude: value('--exclude')?.split(','), logFile: value('--log') })
    if (!out) {
      for (const file of files) process.stdout.write(`===== ${file.name} =====\n${file.content}\n`)
      process.stdout.write(
        `Preview only: nothing written. Files: ${files.map((file) => file.name).join(', ')} of ${BUNDLE_FILES.length}.\n`
      )
      return 0
    }
    // A new folder, so nothing that was there before is shared by mistake.
    fs.mkdirSync(path.resolve(out), { mode: 0o700 })
    for (const file of files) fs.writeFileSync(path.resolve(out, file.name), file.content, { mode: 0o600 })
    process.stdout.write(`Wrote ${files.length} file(s) to ${path.resolve(out)}. Read them before you share them.\n`)
    return 0
  }

  if (command === 'status') {
    const status = await libraryStatus(dir)
    const state = getLibraryEncryption()
    process.stdout.write(`Library folder: ${dir}\n`)
    process.stdout.write(
      `Records: ${status.records} (${status.plaintext} plaintext, ${status.encrypted} encrypted, ${status.unreadable.length} unreadable)\n`
    )
    for (const [kid, count] of Object.entries(status.byKey)) {
      const label =
        state.enabled && 'keys' in state
          ? kid === state.keys.current.id
            ? 'current key'
            : state.keys.previous.some((key) => key.id === kid)
              ? 'previous key'
              : 'key not configured'
          : 'no key configured'
      process.stdout.write(`  key ${kid}: ${count} (${label})\n`)
    }
    process.stdout.write(
      `Encryption: ${state.enabled ? ('error' in state ? `misconfigured (${state.error})` : `on, current key ${state.keys.current.id}`) : 'off'}\n`
    )
    return status.unreadable.length ? 1 : 0
  }

  if (command === 'encrypt') {
    const unknown = rest.filter((arg) => arg !== '--dry-run')
    if (unknown.length) {
      process.stderr.write(`Unknown option "${unknown[0]}"\n\n${HELP}`)
      return 2
    }
    const state = getLibraryEncryption()
    if (!state.enabled) {
      process.stderr.write('Set LIBRARY_ENCRYPTION_KEY (or LIBRARY_ENCRYPTION_KEY_FILE) before encrypting the library.\n')
      return 2
    }
    if ('error' in state) {
      process.stderr.write(`Library encryption is misconfigured: ${state.error}\n`)
      return 2
    }
    const dryRun = rest.includes('--dry-run')
    const report = await migrateLibrary(dir, state.keys, { dryRun })
    process.stdout.write(
      `${dryRun ? 'Dry run: ' : ''}${report.scanned} record(s) scanned, ${report.encrypted} ${dryRun ? 'to encrypt' : 'encrypted'}, ${report.rotated} ${dryRun ? 'to rewrite' : 'rewritten'} with the current key, ${report.alreadyCurrent} already current, ${report.failed.length} failed\n`
    )
    for (const failure of report.failed) process.stderr.write(`  ${failure.id}: ${failure.reason}\n`)
    const fields = resealFields(metadataDatabase(), { dryRun })
    process.stdout.write(
      `${dryRun ? 'Dry run: ' : ''}${fields} database field(s) ${dryRun ? 'to encrypt or rewrite' : 'encrypted or rewritten'}\n`
    )
    if (!dryRun && (report.encrypted || report.rotated)) process.stdout.write('Restart the server so it reloads the library.\n')
    return report.failed.length ? 1 : 0
  }

  if (command === 'migrate') {
    const dryRun = rest.includes('--dry-run')
    const value = (flag: string) => (rest.includes(flag) ? rest[rest.indexOf(flag) + 1] : undefined)
    try {
      const report = await migrateLegacyLibrary({
        dryRun,
        owner: value('--owner'),
        projectName: value('--project'),
        finalize: rest.includes('--finalize'),
      })
      resetProjectStore()
      const { inventory } = report
      process.stdout.write(
        `${dryRun ? 'Dry run: ' : ''}${inventory.records} record(s) found (${inventory.plaintext} plaintext, ${inventory.encrypted} encrypted, ${inventory.unreadable.length} unreadable)\n`
      )
      if (!dryRun) {
        process.stdout.write(
          `Project: ${report.project?.name ?? 'none'} (${report.project?.id ?? '-'})\nBackup: ${report.backupDir ?? 'none'}\n`
        )
        process.stdout.write(
          `${report.copied} copied, ${report.alreadyMigrated} already there, ${report.verified} verified, ${report.contentChecked} read back, ${report.conflicts.length} conflicts, ${report.failed.length} failed\n`
        )
        process.stdout.write(
          report.complete
            ? `Migration complete${report.finalized ? ' and originals moved to library/legacy-migrated' : '. Originals were left in place; run again with --finalize to move them aside'}.\n`
            : 'Migration is not complete.\n'
        )
      }
      for (const id of report.conflicts) process.stderr.write(`  ${id}: a different record already exists in the project\n`)
      for (const failure of report.failed) process.stderr.write(`  ${failure.id}: ${failure.reason}\n`)
      return report.failed.length || report.conflicts.length || (!dryRun && !report.complete) ? 1 : 0
    } catch (error) {
      resetProjectStore()
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
      return 2
    }
  }

  if (command === 'backup' || command === 'verify' || command === 'restore') {
    const value = (flag: string) => (rest.includes(flag) ? rest[rest.indexOf(flag) + 1] : undefined)
    try {
      if (command === 'backup') {
        const out = value('--out')
        if (!out) {
          process.stderr.write('Name the folder for the backup with --out <folder>.\n')
          return 2
        }
        const manifest = await createBackup({ dataDir: getDataDir(), outDir: path.resolve(out) })
        const { counts } = manifest
        process.stdout.write(
          `Backup written to ${path.resolve(out)}\n${counts.projects} project(s), ${counts.collections} collection(s), ${counts.revisions} revision(s), ${counts.records} record(s) (${counts.encrypted} encrypted), ${counts.auditFiles} audit file(s)\n`
        )
        if (manifest.keyIds.length)
          process.stdout.write(
            `Records are sealed with key ${manifest.keyIds.join(', ')}. The keys are not in the backup; store them separately.\n`
          )
        return 0
      }
      const folder = rest.find((arg, index) => !arg.startsWith('--') && rest[index - 1] !== '--to' && rest[index - 1] !== '--out')
      if (!folder) {
        process.stderr.write(`Name the backup folder.\n\n${HELP}`)
        return 2
      }
      if (command === 'verify') {
        const report = await verifyBackup(path.resolve(folder))
        for (const problem of report.problems) process.stderr.write(`  ${problem}\n`)
        process.stdout.write(
          report.ok ? `Backup is intact (${report.manifest?.files.length ?? 0} files).\n` : 'Backup failed verification.\n'
        )
        return report.ok ? 0 : 1
      }
      const to = value('--to')
      if (!to) {
        process.stderr.write('Name the new data folder with --to <folder>.\n')
        return 2
      }
      const state = getLibraryEncryption()
      if (state.enabled && 'error' in state) {
        process.stderr.write(`Library encryption is misconfigured: ${state.error}\n`)
        return 2
      }
      const dryRun = rest.includes('--dry-run')
      const report = await restoreBackup({
        backupDir: path.resolve(folder),
        targetDir: path.resolve(to),
        keys: state.enabled ? state.keys : null,
        dryRun,
      })
      process.stdout.write(
        `${dryRun ? 'Dry run: the backup can be restored. ' : `Restored to ${path.resolve(to)}. `}${report.counts.projects} project(s), ${report.counts.collections} collection(s), ${report.counts.revisions} revision(s), ${report.counts.records} record(s).\n`
      )
      if (report.needsMigration)
        process.stdout.write('The metadata is from an older schema and is upgraded when the server first opens it.\n')
      if (!dryRun) process.stdout.write('Point DATA_DIR at the restored folder and start the server when you are ready.\n')
      return 0
    } catch (error) {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
      if (error instanceof BackupError) for (const problem of error.problems) process.stderr.write(`  ${problem}\n`)
      return error instanceof BackupError ? 1 : 2
    }
  }

  process.stderr.write(`Unknown command "${command}"\n\n${HELP}`)
  return 2
}

function isEntryPoint(): boolean {
  if (!process.argv[1]) return false
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isEntryPoint()) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code
    },
    (error) => {
      process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`)
      process.exitCode = 2
    }
  )
}
