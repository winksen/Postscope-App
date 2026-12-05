import type { Capability, Support } from '../formatAdapter'

/**
 * A static reader for a pinned subset of the Bruno `.bru` text format. Nothing is executed: scripts and tests are kept as
 * text so the secret checks can read them, and secret provider values are never resolved. Every block this reader does not
 * understand is reported with its file and line, so an analysis of a Bruno collection is never presented as complete when
 * part of it was skipped.
 *
 * Pinned to the documented `.bru` layout of Bruno collections with `bruno.json` version "1".
 */
export const BRUNO_SUPPORTED_VERSION = '1'

export interface BruEntry {
  key: string
  value: string
  disabled: boolean
  line: number
}

export interface BruBlock {
  name: string
  /** 1-based line of the opening `name {` and of the closing `}`. */
  startLine: number
  endLine: number
  /** Dictionary entries (`key: value`) for blocks of that kind. */
  entries: BruEntry[]
  /** Raw text for blocks that hold text (bodies, scripts, tests, docs). */
  text: string
  /** Names listed in an array block (`vars:secret [ a, b ]`). */
  list: string[]
}

export interface BruFile {
  path: string
  blocks: BruBlock[]
  warnings: BruWarning[]
}

export interface BruWarning {
  file: string
  line: number
  block: string
  message: string
}

const TEXT_BLOCKS = /^(body:(json|text|xml|sparql|graphql|graphql:vars)|script:(pre-request|post-response)|tests|docs)$/
const LIST_BLOCKS = /^(vars:secret)$/

export const HTTP_METHODS = ['get', 'post', 'put', 'delete', 'patch', 'head', 'options', 'trace']

/** Blocks the reader understands. Anything else is a warning. */
export function isSupportedBlock(name: string): boolean {
  return (
    name === 'meta' ||
    HTTP_METHODS.includes(name) ||
    name === 'headers' ||
    name === 'params:query' ||
    name === 'params:path' ||
    name === 'auth' ||
    /^auth:(bearer|basic|apikey)$/.test(name) ||
    /^body:(json|text|xml|form-urlencoded|multipart-form)$/.test(name) ||
    /^vars(:pre-request)?$/.test(name) ||
    /^script:(pre-request|post-response)$/.test(name) ||
    name === 'tests' ||
    name === 'docs' ||
    name === 'vars:secret'
  )
}

/** Parses the text of one `.bru` file. A block that is not closed is a warning, not a guess. */
export function parseBru(path: string, text: string): BruFile {
  const lines = (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text).split(/\r?\n/)
  const blocks: BruBlock[] = []
  const warnings: BruWarning[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    if (!line.trim()) {
      i += 1
      continue
    }
    const open = /^([A-Za-z][\w:.-]*)\s*([{[])\s*$/.exec(line)
    if (!open) {
      warnings.push({ file: path, line: i + 1, block: '', message: 'Text outside a block was not read.' })
      i += 1
      continue
    }
    const name = open[1]
    const close = open[2] === '{' ? '}' : ']'
    const start = i
    let end = -1
    for (let j = i + 1; j < lines.length; j += 1) {
      if (lines[j] === close || (lines[j].trimEnd() === close && !lines[j].startsWith(' '))) {
        end = j
        break
      }
    }
    if (end === -1) {
      warnings.push({ file: path, line: start + 1, block: name, message: `The block ${name} is not closed, so it was not read.` })
      break
    }
    const body = lines.slice(start + 1, end)
    const block: BruBlock = { name, startLine: start + 1, endLine: end + 1, entries: [], text: '', list: [] }
    if (open[2] === '[' || LIST_BLOCKS.test(name)) {
      block.list = body
        .flatMap((row) => row.split(','))
        .map((item) => item.trim())
        .filter(Boolean)
    } else if (TEXT_BLOCKS.test(name)) {
      // Text blocks are indented by two spaces inside the braces.
      block.text = body.map((row) => (row.startsWith('  ') ? row.slice(2) : row)).join('\n')
    } else {
      body.forEach((row, offset) => {
        if (!row.trim()) return
        const match = /^\s*(~?)([^:]+?)\s*:\s?(.*)$/.exec(row)
        if (!match) {
          warnings.push({
            file: path,
            line: start + 2 + offset,
            block: name,
            message: `A line in ${name} is not key: value and was not read.`,
          })
          return
        }
        block.entries.push({ key: match[2].trim(), value: match[3].trimEnd(), disabled: match[1] === '~', line: start + 2 + offset })
      })
    }
    if (!isSupportedBlock(name))
      warnings.push({ file: path, line: start + 1, block: name, message: `The block ${name} is not supported and was not analyzed.` })
    blocks.push(block)
    i = end + 1
  }
  return { path, blocks, warnings }
}

export const BRUNO_CAPABILITIES: { capabilities: Record<Capability, Support>; notes: Partial<Record<Capability, string>> } = {
  capabilities: {
    requests: 'full',
    folders: 'full',
    auth: 'partial',
    headers: 'full',
    bodies: 'partial',
    scripts: 'partial',
    variables: 'partial',
    environments: 'partial',
    savedResponses: 'none',
    sourcePointers: 'full',
    repair: 'partial',
  },
  notes: {
    auth: 'bearer, basic and apikey are read; oauth2, digest, awsv4 and other modes are not',
    bodies: 'json, text, xml, form-urlencoded and multipart-form are read; graphql is not',
    scripts: 'scripts are read as text for secret checks and are never run',
    variables: 'request variables are read; secret provider values are never resolved',
    environments: 'nonsecret values are read; secret provider values are unknown and never resolved',
    savedResponses: 'example responses are not read',
    repair:
      'only a value on a header or auth line can become a variable, as a verified text edit; every other fix is manual guidance and files are never rewritten by the Postman repair engine',
  },
}
