/**
 * Representative inputs for the performance measurements. Every case is generated, never random: the same call
 * returns byte-identical text, so two runs measure the same work. Tokens in the generated text are assembled at run
 * time from fragments, so no realistic credential is stored in the repository and secret scanners stay quiet.
 *
 * `build(scale)` returns `{ text, environments }`. `scale` shrinks a case for tests (1 is the measured size).
 * `packs` lists the rule packs the case is meant to switch on (packs follow the content, so the identity packs run for
 * every case that holds identity requests); the harness fails when the audit disagrees, so a
 * corpus case cannot silently stop exercising the code it stands for.
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const sample = (name) => JSON.parse(fs.readFileSync(path.join(root, 'public', 'samples', name), 'utf8'))
const SCHEMA = 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json'

/** A fake provider token, assembled so it never appears as one string in the source. */
const fakeToken = (index) => ['ghp', '_', 'A1b2C3d4E5f6G7h8I9j0', String(index).padStart(16, '0')].join('')

function repeatFolders(base, copies) {
  const item = []
  for (let copy = 0; copy < copies; copy += 1) {
    for (const folder of JSON.parse(JSON.stringify(base.item))) item.push({ ...folder, name: `${folder.name} ${copy}` })
  }
  return { ...base, item }
}

const at = (scale, full, minimum = 1) => Math.max(minimum, Math.round(full * scale))

export const CORPUS = [
  {
    id: 'small',
    description: 'The bundled default sample: what most imports look like',
    packs: ['core', 'iam-am', 'iam-iga', 'iam-pam', 'iam-platform'],
    runs: 15,
    build: () => ({ text: JSON.stringify(sample('default.postman_collection.json')), environments: [] }),
  },
  {
    id: 'requests-6000',
    description: 'The messy sample repeated to about 6000 requests (the budgeted reference case)',
    packs: ['core', 'iam-am', 'iam-iga', 'iam-pam', 'iam-platform'],
    runs: 9,
    build: (scale = 1) => ({
      text: JSON.stringify(repeatFolders(sample('messy-large.postman_collection.json'), at(scale, 40))),
      environments: [],
    }),
  },
  {
    id: 'iam-heavy',
    description: 'The three IAM samples repeated: OAuth, SCIM, governance and privileged access on every identity pack',
    packs: ['core', 'iam-am', 'iam-iga', 'iam-pam', 'iam-platform'],
    runs: 5,
    build: (scale = 1) => {
      const parts = [
        'iam-access-management.postman_collection.json',
        'iam-provisioning-governance.postman_collection.json',
        'iam-privileged-access.postman_collection.json',
      ].map(sample)
      const copies = at(scale, 60)
      const item = []
      for (let copy = 0; copy < copies; copy += 1) {
        for (const part of parts) item.push({ name: `${part.info.name} ${copy}`, item: JSON.parse(JSON.stringify(part.item)) })
      }
      return { text: JSON.stringify({ info: { name: 'IAM heavy', schema: SCHEMA }, item }), environments: [] }
    },
  },
  {
    id: 'deep-folders',
    description: 'Folders nested 95 levels (the parser stops at 100) with a request at every level',
    packs: ['core'],
    runs: 15,
    build: (scale = 1) => {
      const depth = at(scale, 95, 3)
      let node = { name: 'Leaf', request: { method: 'GET', url: 'https://api.example.com/leaf', description: 'Deepest request.' } }
      for (let level = depth; level >= 1; level -= 1) {
        node = {
          name: `Level ${level}`,
          item: [
            {
              name: `Request ${level}`,
              request: {
                method: 'POST',
                url: `https://api.example.com/l${level}`,
                description: 'x',
                body: { mode: 'raw', raw: '{"a":1}' },
              },
            },
            node,
          ],
        }
      }
      return { text: JSON.stringify({ info: { name: 'Deep', schema: SCHEMA }, item: [node] }), environments: [] }
    },
  },
  {
    id: 'long-bodies',
    description: 'Requests with 40 KB JSON bodies that hold repeated keys, URLs and fake tokens (body scanning cost)',
    packs: ['core'],
    runs: 3,
    build: (scale = 1) => {
      const requests = at(scale, 250)
      const body = (index) => {
        const entries = []
        for (let entry = 0; entry < 420; entry += 1) {
          entries.push(
            `"field${entry}":"value ${index}-${entry} https://svc${entry % 7}.example.com/path/${entry}","note${entry}":"${entry % 53 === 0 ? fakeToken(index * 1000 + entry) : 'plain text'}"`
          )
        }
        return `{${entries.join(',')}}`
      }
      const item = Array.from({ length: requests }, (_, index) => ({
        name: `Bulk ${index}`,
        request: {
          method: 'POST',
          url: `https://api.example.com/bulk/${index}`,
          description: 'Large body.',
          header: [],
          body: { mode: 'raw', raw: body(index) },
        },
      }))
      return { text: JSON.stringify({ info: { name: 'Long bodies', schema: SCHEMA }, item }), environments: [] }
    },
  },
  {
    id: 'many-environments',
    description: 'A small collection with 150 environment files of 60 variables each, including fake secret values',
    packs: ['core'],
    runs: 5,
    build: (scale = 1) => {
      const files = at(scale, 150)
      const environments = Array.from({ length: files }, (_, file) =>
        JSON.stringify({
          name: `Environment ${file}`,
          values: Array.from({ length: 60 }, (_, index) => ({
            key: index % 10 === 0 ? `apiToken${index}` : `setting${index}`,
            value: index % 10 === 0 ? fakeToken(file * 100 + index) : `https://host${file}.example.com/v${index}`,
            type: index % 10 === 0 ? 'secret' : 'default',
            enabled: true,
          })),
          _postman_variable_scope: 'environment',
        })
      )
      const item = Array.from({ length: 20 }, (_, index) => ({
        name: `Call ${index}`,
        request: { method: 'GET', url: `{{setting1}}/items/${index}`, description: 'Uses an environment variable.', header: [] },
      }))
      return { text: JSON.stringify({ info: { name: 'Many environments', schema: SCHEMA }, item }), environments }
    },
  },
]
