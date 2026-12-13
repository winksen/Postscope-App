import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { readSecretFiles } from '../server/loadEnv'

test('a setting can come from a secret file, and a value already set wins', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'postscope-secret-'))
  try {
    const file = path.join(dir, 'password')
    fs.writeFileSync(file, 'from-the-file-0123456789\n')
    const env: NodeJS.ProcessEnv = { BASIC_AUTH_PASSWORD_FILE: file, METRICS_TOKEN: 'kept', METRICS_TOKEN_FILE: file }
    readSecretFiles(env)
    assert.equal(env.BASIC_AUTH_PASSWORD, 'from-the-file-0123456789')
    assert.equal(env.METRICS_TOKEN, 'kept')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('the production profile keeps its hardening', () => {
  const profile = fs.readFileSync('deploy/compose.prod.yaml', 'utf8')
  for (const line of ['read_only: true', "user: '1000:1000'", 'no-new-privileges:true', 'mem_limit:', 'pids_limit:', "'127.0.0.1:"])
    assert.ok(profile.includes(line), line)
  assert.ok(!/BASIC_AUTH_PASSWORD:|LIBRARY_ENCRYPTION_KEY:/.test(profile), 'secrets are files, not variables')
})
