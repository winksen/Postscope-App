import type { RuleDefinition } from './rules'

/**
 * Definitions of the optional `quality` pack (V0.4.30). These are collection quality conventions, not security
 * failures: they are info severity, off unless the pack is switched on, and each one describes what the export does not
 * show, never what the running service lacks.
 */
export const QUALITY_RULE_IDS = [
  'QUALITY_THIN_DESCRIPTION',
  'QUALITY_NO_ERROR_EXAMPLE',
  'QUALITY_NO_PAGINATION_EXAMPLE',
  'QUALITY_NO_IDEMPOTENCY_EXAMPLE',
  'QUALITY_NO_VERSION_METADATA',
] as const
export type QualityRuleId = (typeof QUALITY_RULE_IDS)[number]

export const QUALITY_RULE_DEFINITIONS: RuleDefinition[] = [
  {
    id: 'QUALITY_THIN_DESCRIPTION',
    title: 'Request description adds nothing',
    description:
      'A request has a description that is empty of detail: very short, or the same words as the request name. Readers cannot tell what the request is for from the description alone.',
    recommendation: 'Say what the request does, what it needs and what it returns, in a sentence or two.',
    severity: 'info',
    category: 'hygiene',
    pack: 'quality',
    tags: ['quality', 'documentation'],
  },
  {
    id: 'QUALITY_NO_ERROR_EXAMPLE',
    title: 'No error example saved with the request',
    description:
      'The collection documents saved examples for some requests, but this request has no saved example with a 4xx or 5xx status. This describes the export only; it says nothing about how the service handles errors.',
    recommendation: 'Save an example of a typical error response (for example 400, 401 or 404) so consumers know its shape.',
    severity: 'info',
    category: 'hygiene',
    pack: 'quality',
    tags: ['quality', 'examples'],
  },
  {
    id: 'QUALITY_NO_PAGINATION_EXAMPLE',
    title: 'List request shows no pagination parameter',
    description:
      'A GET request for a collection of resources has no pagination parameter (limit, page, cursor, offset) in the export. The service may paginate by default or through headers; this only reports that the example does not show it.',
    recommendation: 'Include the pagination parameters the API supports, or note in the description that results are not paginated.',
    severity: 'info',
    category: 'hygiene',
    pack: 'quality',
    tags: ['quality', 'pagination'],
  },
  {
    id: 'QUALITY_NO_IDEMPOTENCY_EXAMPLE',
    title: 'Create request shows no idempotency key',
    description:
      'A POST request that creates a resource sends no idempotency header in the export. Whether the service supports idempotency is not something an export can show.',
    recommendation: 'If the API supports idempotency keys, show the header in the example so retries are safe for consumers.',
    severity: 'info',
    category: 'hygiene',
    pack: 'quality',
    tags: ['quality', 'idempotency'],
  },
  {
    id: 'QUALITY_NO_VERSION_METADATA',
    title: 'No API version shown in the collection',
    description:
      'No request shows an API version in its path, a version header or query parameter, and no collection variable names one. The service may be versioned in a way the export does not capture.',
    recommendation:
      'Show the API version in the URL, a header or a collection variable so consumers know which version the examples target.',
    severity: 'info',
    category: 'hygiene',
    pack: 'quality',
    tags: ['quality', 'versioning'],
  },
]
