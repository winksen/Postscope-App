// Backup, restore, interrupted key rotation and record corruption on a generated store, with measured times.
//   npm run drill:recovery                 3 projects of 200 records
//   npm run drill:recovery -- 3 20         smaller
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'

export interface DrillStep {
  name: string
  ok: boolean
  ms: number
  note: string
}

const OLD = 'a1'.repeat(32)
const NEW = 'b2'.repeat(32)

export async function runDrill(projects: number, records: number): Promise<DrillStep[]> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'postscope-drill-'))
  const data = path.join(root, 'data')
  const saved = { ...process.env }
  Object.assign(process.env, { DATA_DIR: data, LOG_LEVEL: 'error', LIBRARY_ENCRYPTION_KEY: OLD })
  delete process.env.LIBRARY_ENCRYPTION_KEY_PREVIOUS
  const { createBackup, restoreBackup } = await import('../server/backup')
  const { checkIntegrity } = await import('../server/integrity')
  const { migrateLibrary } = await import('../server/libraryMaintenance')
  const { saveCollection, withLibraryScope, resetLibraryCache } = await import('../server/libraryStore')
  const { createProject, resetProjectStore } = await import('../server/projectStore')
  const { parseProvenance, recordRevision } = await import('../server/revisions')
  const { getLibraryDir, getLibraryEncryption } = await import('../server/runtimeConfig')
  const keys = () => {
    const state = getLibraryEncryption()
    if (!state.enabled || 'error' in state) throw new Error('keys are not usable')
    return state.keys
  }
  const steps: DrillStep[] = []
  const step = async (name: string, work: () => Promise<[boolean, string]>) => {
    const start = performance.now()
    const [ok, note] = await work()
    steps.push({ name, ok, ms: performance.now() - start, note })
  }
  try {
    resetProjectStore()
    resetLibraryCache()
    const ids: string[] = []
    const save = (project: string, label: string) =>
      withLibraryScope(project, async () => {
        const body = JSON.stringify({ info: { name: label }, item: [{ name: label, request: { url: `https://example.test/${label}` } }] })
        const meta = await saveCollection(body, label)
        recordRevision(project, meta, parseProvenance({}, 'drill'))
      })
    for (let p = 0; p < projects; p += 1) {
      const project = await createProject({ id: 'act_drill', subject: 'drill@example.test' } as never, `Drill ${p}`)
      ids.push(project.id)
      for (let r = 0; r < records; r += 1) await save(project.id, `c${p}-${r}`)
    }
    const total = projects * records
    const backup = path.join(root, 'backup')
    await step('backup', async () => {
      const manifest = await createBackup({ dataDir: data, outDir: backup })
      return [manifest.counts.records === total, `${manifest.counts.records} records`]
    })
    await save(ids[0], 'written-after-backup')

    await step('restore to a clean folder', async () => {
      const report = await restoreBackup({ backupDir: backup, targetDir: path.join(root, 'restored'), keys: keys() })
      const lost = total + 1 - report.counts.records
      return [report.counts.records === total && lost === 1, `${report.counts.records} records back, ${lost} written after the backup lost`]
    })

    process.env.LIBRARY_ENCRYPTION_KEY = NEW
    process.env.LIBRARY_ENCRYPTION_KEY_PREVIOUS = OLD
    await step('interrupted key rotation', async () => {
      // Only the first project is rotated, as if the run stopped there.
      await migrateLibrary(path.join(getLibraryDir(), 'projects', ids[0]), keys())
      const half = await checkIntegrity(getLibraryDir(), keys())
      for (const id of ids) await migrateLibrary(path.join(getLibraryDir(), 'projects', id), keys())
      const done = await checkIntegrity(getLibraryDir(), { current: keys().current, previous: [] })
      return [half.findings.length === 0 && done.findings.length === 0, `${done.checked} records readable with the new key alone`]
    })

    await step('corrupt record: find, quarantine, restore from backup', async () => {
      const dir = path.join(getLibraryDir(), 'projects', ids[0])
      const name = fs.readdirSync(path.join(backup, 'library', 'projects', ids[0]))[0]
      fs.writeFileSync(path.join(dir, name), '{"torn')
      const found = await checkIntegrity(getLibraryDir(), keys(), { quarantine: true })
      fs.copyFileSync(path.join(backup, 'library', 'projects', ids[0], name), path.join(dir, name))
      // The backup copy is sealed with the old key, which is still configured as a previous key.
      const after = await checkIntegrity(getLibraryDir(), keys())
      return [found.quarantined.length === 1 && after.findings.length === 0, 'one record quarantined and put back']
    })
  } finally {
    resetProjectStore()
    resetLibraryCache()
    for (const name of ['DATA_DIR', 'LOG_LEVEL', 'LIBRARY_ENCRYPTION_KEY', 'LIBRARY_ENCRYPTION_KEY_PREVIOUS']) {
      if (saved[name] === undefined) delete process.env[name]
      else process.env[name] = saved[name]
    }
    fs.rmSync(root, { recursive: true, force: true })
  }
  return steps
}

if (process.argv[1]?.endsWith('recoveryDrill.ts')) {
  const [projects = 3, records = 200] = process.argv.slice(2).map(Number)
  void runDrill(projects, records).then((steps) => {
    for (const step of steps)
      process.stdout.write(`${step.ok ? 'ok  ' : 'FAIL'} ${step.name}: ${(step.ms / 1000).toFixed(2)} s, ${step.note}\n`)
    process.stdout.write(
      `${projects} projects x ${records} records, ${os.cpus()[0].model.trim()}, ${process.platform}, Node ${process.version}\n`
    )
    if (steps.some((step) => !step.ok)) process.exitCode = 1
  })
}
