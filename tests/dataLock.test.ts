import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { DataDirBusyError, lockDataDir } from '../server/dataLock'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'postscope-lock-'))
after(() => fs.rmSync(dir, { recursive: true, force: true }))

const env = {
  ...process.env,
  DATA_DIR: dir,
  LOGGING_MODE: 'hybrid',
  BASIC_AUTH_USER: 'ops',
  BASIC_AUTH_PASSWORD: 'a-long-test-password-value',
}

test('a second writer is refused while the first lives, and the lock frees itself when it dies', async () => {
  const holder = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      '-e',
      `import('./server/dataLock.ts').then((m) => { m.lockDataDir(process.env.DATA_DIR); console.log('held') }); setInterval(() => {}, 1000)`,
    ],
    { env, stdio: ['ignore', 'pipe', 'inherit'] }
  )
  const exited = new Promise((resolve) => holder.once('exit', resolve))
  try {
    await new Promise((resolve, reject) => {
      holder.stdout.once('data', resolve)
      holder.once('exit', () => reject(new Error('the holder did not start')))
    })
    assert.throws(() => lockDataDir(dir), DataDirBusyError)

    const second = spawnSync(process.execPath, ['--import', 'tsx', 'server/index.ts'], {
      env: { ...env, PORT: '39117' },
      encoding: 'utf8',
      timeout: 30_000,
    })
    assert.equal(second.status, 1)
    assert.match(second.stdout + second.stderr, /Another process is already writing/)
  } finally {
    // Killed, not shut down: the worst way for a writer to end.
    holder.kill('SIGKILL')
    await exited
  }
  const release = lockDataDir(dir)
  assert.throws(() => lockDataDir(dir), DataDirBusyError)
  release()
  lockDataDir(dir)()
})
