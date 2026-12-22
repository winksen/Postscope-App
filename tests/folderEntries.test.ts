import assert from 'node:assert/strict'
import test from 'node:test'
import { isSkippedDirectory, toBrowserFiles } from '../src/lib/folderEntries'

const picked = (webkitRelativePath: string, name = webkitRelativePath.split('/').pop() as string) =>
  ({ name, webkitRelativePath, size: 1, text: async () => '' }) as unknown as File

test('paths of a picked folder are relative to it', () => {
  const files = toBrowserFiles([picked('shop/bruno.json'), picked('shop/users/list.bru')])
  assert.deepEqual(
    files.map((f) => f.path),
    ['bruno.json', 'users/list.bru']
  )
})

test('a picked folder named like a dot directory is not part of the paths', () => {
  const files = toBrowserFiles([picked('.foo/bruno.json'), picked('.foo/api/c.postman_collection.json')])
  assert.deepEqual(
    files.map((f) => f.path),
    ['bruno.json', 'api/c.postman_collection.json']
  )
})

test('plain files keep their names', () => {
  const files = toBrowserFiles([picked('', 'a.json'), picked('', 'b.postman_environment.json')])
  assert.deepEqual(
    files.map((f) => f.path),
    ['a.json', 'b.postman_environment.json']
  )
})

test('dependency and dot directories are skipped when a dropped folder is walked', () => {
  assert.equal(isSkippedDirectory('node_modules'), true)
  assert.equal(isSkippedDirectory('.git'), true)
  assert.equal(isSkippedDirectory('.cache'), true)
  assert.equal(isSkippedDirectory('users'), false)
})
