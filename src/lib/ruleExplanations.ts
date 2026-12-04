import { RULES, type RuleDefinition, type RuleId } from './rules'

/** What a rule looked at: a value written in the file, the shape of the file, a pattern in text, or something missing from the file. */
export type EvidenceBasis = 'literal' | 'structure' | 'pattern' | 'absence'
export type Confidence = 'high' | 'medium' | 'low'

export interface RuleExplanation {
  ruleId: RuleId
  /** Why the rule fires, in the rule's own words. */
  why: string
  /** When it applies at all. */
  applicability: string
  basis: EvidenceBasis
  confidence: Confidence
  /** What static analysis of an export cannot establish for this rule. */
  limits: string
  remediation: string
}

/** Rules whose basis is not the default `pattern`. */
const LITERAL: RuleId[] = [
  'HARDCODED_PASSWORD',
  'HARDCODED_TOKEN',
  'HARDCODED_API_KEY',
  'HARDCODED_SECRET',
  'HARDCODED_AUTH_CREDENTIAL',
  'SECRET_IN_QUERY',
  'CREDENTIALS_IN_URL',
  'SECRET_IN_SCRIPT',
  'SECRET_IN_COLLECTION_VARIABLE',
  'SECRET_IN_ENVIRONMENT',
  'SECRET_IN_SAVED_RESPONSE',
  'KNOWN_SECRET_PATTERN',
  'BASIC_AUTH_PLAINTEXT',
  'SECRET_LOGGED_IN_SCRIPT',
  'HARDCODED_BASEURL',
  'HARDCODED_ENV_URL',
  'INSECURE_HTTP',
  'TLS_VERIFICATION_DISABLED',
  'JWT_ALG_NONE',
  'JWT_LONG_LIVED',
  'JWT_SENSITIVE_CLAIMS',
  'JWT_EXPIRED_STORED',
  'ID_TOKEN_AS_BEARER',
  'SAML_ASSERTION_CAPTURED',
  'SAML_IDP_METADATA_HTTP',
  'OAUTH_TOKEN_ENDPOINT_HTTP',
  'OAUTH_TOKEN_IN_URL',
  'OAUTH_REDIRECT_URI_UNSAFE',
  'OAUTH_IMPLICIT_GRANT',
  'OAUTH_PASSWORD_GRANT',
  'OAUTH_PKCE_PLAIN',
  'OAUTH_BROAD_SCOPE',
  'OAUTH_CLIENT_SECRET_POST',
  'PAM_RETRIEVED_SECRET_CAPTURED',
  'PAM_VAULT_TOKEN_LITERAL',
  'PAM_PRIVILEGED_ACCOUNT_LITERAL',
  'TENANT_IDENTIFIER_HARDCODED',
  'PII_IN_SAVED_RESPONSE',
  'PII_IN_REQUEST_BODY',
  'SESSION_COOKIE_FLAGS',
  'PAM_ROOT_TOKEN_USAGE',
]
const STRUCTURE: RuleId[] = [
  'NO_COLLECTION_VARIABLES',
  'UNUSED_COLLECTION_VARIABLE',
  'EMPTY_HEADERS',
  'DUPLICATE_REQUEST_NAMES',
  'PLACEHOLDER_REQUEST_NAMES',
  'ROOT_LEVEL_REQUESTS',
  'DEEP_FOLDER_NESTING',
  'GET_WITH_BODY',
  'SUPPRESSION_EXPIRED',
  'SUPPRESSION_INVALID',
  'UNDEFINED_VARIABLE',
  'INCONSISTENT_AUTH',
  'DEPRECATED_IDENTITY_API',
]
/** Rules that report something that is not in the export. They are the least certain: the missing piece may exist outside the file. */
const ABSENCE: RuleId[] = [
  'MISSING_AUTH',
  'MISSING_DESCRIPTION',
  'OAUTH_PKCE_MISSING',
  'OAUTH_STATE_MISSING',
  'TOKEN_REVOCATION_NOT_COVERED',
  'JML_LEAVER_NOT_COVERED',
  'LEAVER_DELETE_WITHOUT_DISABLE',
  'LEAVER_SESSION_NOT_REVOKED',
  'PAM_RETRIEVAL_WITHOUT_REASON',
  'PAM_CHECKOUT_WITHOUT_CHECKIN',
  'SCIM_UNBOUNDED_LIST',
  'GOVERNANCE_SELF_APPROVAL',
  'QUALITY_NO_ERROR_EXAMPLE',
  'QUALITY_NO_PAGINATION_EXAMPLE',
  'QUALITY_NO_IDEMPOTENCY_EXAMPLE',
  'QUALITY_NO_VERSION_METADATA',
  'MIXED_TENANT_ENVIRONMENTS',
]

const BASIS = new Map<string, EvidenceBasis>([
  ...LITERAL.map((id) => [id, 'literal'] as [string, EvidenceBasis]),
  ...STRUCTURE.map((id) => [id, 'structure'] as [string, EvidenceBasis]),
  ...ABSENCE.map((id) => [id, 'absence'] as [string, EvidenceBasis]),
])

const CONFIDENCE: Record<EvidenceBasis, Confidence> = { literal: 'high', structure: 'high', pattern: 'medium', absence: 'low' }

const LIMITS: Record<EvidenceBasis, string> = {
  literal:
    'It reports a value written in the exported file. It does not show whether the value is live, reachable or still accepted by the service.',
  structure: 'It describes the structure of the exported file only, not how the collection is used.',
  pattern:
    'It is a static pattern match on the exported text. A custom convention can make it wrong in either direction, and nothing is executed.',
  absence:
    'It reports something that is not in the export. An export is not the running service: a gateway, a shared pre-request script, another collection or a step run elsewhere may provide this control, so this is a review prompt and not evidence that the control is missing.',
}

function applicability(rule: RuleDefinition): string {
  if (rule.pack === 'core') return 'Applies to every collection.'
  return `Applies when the ${rule.pack} pack runs: automatically when the collection shows identity signals, or when the pack is switched on.`
}

export function explainRule(ruleId: RuleId): RuleExplanation {
  const rule = RULES[ruleId]
  const basis = BASIS.get(ruleId) ?? 'pattern'
  return {
    ruleId,
    why: rule.description,
    applicability: applicability(rule),
    basis,
    confidence: CONFIDENCE[basis],
    limits: LIMITS[basis],
    remediation: rule.recommendation,
  }
}

const BASIS_LABEL: Record<EvidenceBasis, string> = {
  literal: 'a value written in the file',
  structure: 'the structure of the file',
  pattern: 'a text pattern',
  absence: 'something missing from the export',
}

/** One short line for reports and dialogs. */
export function confidenceLine(ruleId: RuleId): string {
  const explanation = explainRule(ruleId)
  return `Confidence ${explanation.confidence}: based on ${BASIS_LABEL[explanation.basis]}.`
}
