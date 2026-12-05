/**
 * Recognizes what a file or a folder is, and says so plainly when PostScope cannot read it. A file that is not supported gets
 * a message that names what it looks like and what is supported, so a person is never left with a parse error.
 */
export type DetectedFormat =
  'postman-collection' | 'postman-environment' | 'bruno-collection' | 'bruno-file' | 'openapi' | 'unsupported' | 'unknown'

export interface Detection {
  format: DetectedFormat
  supported: boolean
  /** Short name of what the file looks like, also for unsupported ones. */
  looksLike: string
  /** Version when the file states one. */
  version?: string
  /** Plain sentence for the person using the tool. */
  message: string
}

export const SUPPORTED_SUMMARY =
  'Postman collections (v2.0 and v2.1), Postman environments, Bruno collection folders and OpenAPI 3.0 and 3.1 descriptions'

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

const unsupported = (looksLike: string, why: string): Detection => ({
  format: 'unsupported',
  supported: false,
  looksLike,
  message: `This looks like ${looksLike}. ${why} PostScope reads ${SUPPORTED_SUMMARY}.`,
})

function fromJson(value: unknown): Detection {
  if (!isRecord(value))
    return {
      format: 'unknown',
      supported: false,
      looksLike: 'JSON that is not an object',
      message: `This JSON is not a collection or an environment. PostScope reads ${SUPPORTED_SUMMARY}.`,
    }
  if (Array.isArray(value.item) && isRecord(value.info)) {
    const schema = typeof value.info.schema === 'string' ? value.info.schema : ''
    const version = /\/v(2\.[01])(?:\.\d+)?\//.exec(schema)?.[1]
    return {
      format: 'postman-collection',
      supported: true,
      looksLike: 'a Postman collection',
      ...(version ? { version } : {}),
      message: `Postman collection${version ? ` v${version}` : ''}.`,
    }
  }
  if (Array.isArray(value.requests) && typeof value.id === 'string' && !('item' in value))
    return unsupported('a Postman collection in the old v1 format', 'Export it again as Collection v2.1 from Postman.')
  if (Array.isArray(value.values) && ('_postman_variable_scope' in value || typeof value.name === 'string'))
    return { format: 'postman-environment', supported: true, looksLike: 'a Postman environment', message: 'Postman environment export.' }
  if (typeof value.openapi === 'string')
    return {
      format: 'openapi',
      supported: /^3\.[01]\./.test(value.openapi),
      looksLike: 'an OpenAPI description',
      version: value.openapi,
      message: /^3\.[01]\./.test(value.openapi)
        ? `OpenAPI ${value.openapi}.`
        : `OpenAPI ${value.openapi.slice(0, 20)} is not supported. PostScope reads 3.0 and 3.1.`,
    }
  if (typeof value.swagger === 'string')
    return unsupported(`a Swagger ${value.swagger.slice(0, 10)} (OpenAPI 2) description`, 'Convert it to OpenAPI 3.0 or 3.1 first.')
  if (value._type === 'export' && Array.isArray(value.resources))
    return unsupported('an Insomnia export', 'Export the requests as a Postman collection or save them as a Bruno collection.')
  if (isRecord(value.log) && Array.isArray(value.log.entries))
    return unsupported('a HAR capture', 'A capture holds recorded traffic, not a collection.')
  if (typeof value.v === 'number' && (Array.isArray(value.requests) || Array.isArray(value.folders)))
    return unsupported('a Hoppscotch collection', 'Export it as a Postman collection.')
  if (Array.isArray(value.item) || Array.isArray(value.requests))
    return {
      format: 'unknown',
      supported: false,
      looksLike: 'a collection without the information block',
      message: `This has a list of requests but is not a Postman collection v2. PostScope reads ${SUPPORTED_SUMMARY}.`,
    }
  return {
    format: 'unknown',
    supported: false,
    looksLike: 'a JSON file PostScope does not know',
    message: `PostScope does not recognize this JSON. It reads ${SUPPORTED_SUMMARY}.`,
  }
}

/** Detects a single file from its name and text. */
export function detectFile(name: string, text: string): Detection {
  const trimmed = (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text).trim()
  if (!trimmed) return { format: 'unknown', supported: false, looksLike: 'an empty file', message: 'The file is empty.' }
  if (
    /\.bru$/i.test(name) ||
    (/^(meta|get|post|put|delete|patch|head|options|vars|headers|auth)(:[\w-]+)?\s*\{/m.test(trimmed.slice(0, 400)) &&
      !/^[[{]/.test(trimmed))
  )
    return {
      format: 'bruno-file',
      supported: false,
      looksLike: 'a single Bruno request file',
      message:
        'This is one Bruno request. Open the whole collection folder (the one with bruno.json) so folders and environments are read too.',
    }
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return fromJson(JSON.parse(trimmed))
    } catch {
      return {
        format: 'unknown',
        supported: false,
        looksLike: 'JSON that is not valid',
        message: 'The file looks like JSON but is not valid JSON, so it was not read.',
      }
    }
  }
  if (/^openapi\s*:\s*['"]?3\.[01]/m.test(trimmed))
    return { format: 'openapi', supported: true, looksLike: 'an OpenAPI description (YAML)', message: 'OpenAPI description in YAML.' }
  if (/^openapi\s*:/m.test(trimmed))
    return {
      format: 'openapi',
      supported: false,
      looksLike: 'an OpenAPI description (YAML)',
      message: 'This OpenAPI version is not supported. PostScope reads 3.0 and 3.1.',
    }
  if (/^swagger\s*:/m.test(trimmed)) return unsupported('a Swagger (OpenAPI 2) description', 'Convert it to OpenAPI 3.0 or 3.1 first.')
  return {
    format: 'unknown',
    supported: false,
    looksLike: 'a file PostScope does not know',
    message: `PostScope does not recognize this file. It reads ${SUPPORTED_SUMMARY}.`,
  }
}

/** Detects a folder from the relative paths in it. */
export function detectFolder(paths: readonly string[]): Detection {
  if (paths.includes('bruno.json'))
    return { format: 'bruno-collection', supported: true, looksLike: 'a Bruno collection', message: 'Bruno collection folder.' }
  if (paths.some((path) => path.endsWith('.bru')))
    return {
      format: 'bruno-collection',
      supported: true,
      looksLike: 'Bruno request files without bruno.json',
      message:
        'Bruno request files were found without bruno.json. They are read as a collection without its settings, which is reported as a warning.',
    }
  if (paths.some((path) => /(^|\/)opencollection\.ya?ml$/i.test(path) || (/\.yml$/.test(path) && /(^|\/)collection\.yml$/.test(path))))
    return unsupported('a Bruno collection in the OpenCollection YAML format', 'Only the .bru file format is read.')
  return {
    format: 'unknown',
    supported: false,
    looksLike: 'a folder without a known collection',
    message: `No Bruno collection was found in this folder. PostScope reads ${SUPPORTED_SUMMARY}.`,
  }
}
