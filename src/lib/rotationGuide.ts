import { SECRET_PATTERNS, containsSecretPattern } from './secretPatterns'
import { isRuleId, type RuleId } from './rules'

/** Rules whose finding is a credential that may have been exposed. Redacting or removing it from a file does not revoke it. */
const CREDENTIAL_RULES: ReadonlySet<RuleId> = new Set<RuleId>([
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
])

export function isCredentialRule(ruleId: string): boolean {
  return isRuleId(ruleId) && CREDENTIAL_RULES.has(ruleId)
}

export interface ProviderGuide {
  id: string
  label: string
  /** Where the credential is managed. PostScope never opens it, calls it or tests the credential. */
  console: string
  steps: string[]
}

/** Provider specific steps, keyed by the label of the secret pattern that matched. */
const PROVIDERS: Array<{ match: RegExp; guide: ProviderGuide }> = [
  {
    match: /GitHub/i,
    guide: {
      id: 'github',
      label: 'GitHub',
      console: 'https://github.com/settings/tokens',
      steps: [
        'Revoke the token in the account or organization settings and create a replacement with the narrowest scopes.',
        'Review the security log for use of the old token since it was exposed.',
      ],
    },
  },
  {
    match: /GitLab/i,
    guide: {
      id: 'gitlab',
      label: 'GitLab',
      console: 'https://gitlab.com/-/user_settings/personal_access_tokens',
      steps: [
        'Revoke the token under access tokens and issue a replacement with the narrowest scopes.',
        'Check the audit events for activity with the old token.',
      ],
    },
  },
  {
    match: /AWS/i,
    guide: {
      id: 'aws',
      label: 'AWS',
      console: 'https://console.aws.amazon.com/iam/',
      steps: [
        'Make the access key inactive, create a new one, move every user of it, then delete the old key.',
        'Review CloudTrail for calls made with the old key since the exposure.',
      ],
    },
  },
  {
    match: /Google/i,
    guide: {
      id: 'google',
      label: 'Google Cloud',
      console: 'https://console.cloud.google.com/apis/credentials',
      steps: [
        'Create a restricted replacement key, switch callers to it, then delete the exposed key.',
        'Restrict the new key by API and by caller.',
      ],
    },
  },
  {
    match: /Slack/i,
    guide: {
      id: 'slack',
      label: 'Slack',
      console: 'https://api.slack.com/apps',
      steps: [
        'Rotate the token or regenerate the webhook URL in the app settings.',
        'A webhook URL is itself the credential: anyone who has it can post.',
      ],
    },
  },
  {
    match: /Stripe/i,
    guide: {
      id: 'stripe',
      label: 'Stripe',
      console: 'https://dashboard.stripe.com/apikeys',
      steps: [
        'Roll the key in the dashboard; rolling lets the old key keep working for a short, chosen time while callers switch.',
        'Review recent API requests and webhooks for activity you do not recognize.',
      ],
    },
  },
  {
    match: /OpenAI/i,
    guide: {
      id: 'openai',
      label: 'OpenAI',
      console: 'https://platform.openai.com/api-keys',
      steps: ['Delete the key, create a new one in the right project, and review usage since the exposure.'],
    },
  },
  {
    match: /Anthropic/i,
    guide: {
      id: 'anthropic',
      label: 'Anthropic',
      console: 'https://console.anthropic.com/settings/keys',
      steps: ['Disable the key, create a new one, and review usage since the exposure.'],
    },
  },
  {
    match: /npm/i,
    guide: {
      id: 'npm',
      label: 'npm',
      console: 'https://www.npmjs.com/settings/~/tokens',
      steps: [
        'Revoke the token and create a granular one limited to the packages it needs.',
        'Check recent package publishes for versions you did not make.',
      ],
    },
  },
]

const GENERIC: ProviderGuide = {
  id: 'generic',
  label: 'The service that issued it',
  console: '',
  steps: ['Open the issuing service, revoke or rotate the credential there, and move every user of it to the new one.'],
}

/** Provider named by the finding location (it carries the pattern label, for example `header (GitHub token)`), or the generic guide. */
export function providerFor(location: string | undefined): ProviderGuide {
  if (!location) return GENERIC
  for (const pattern of SECRET_PATTERNS) {
    if (location.includes(`(${pattern.label})`)) return PROVIDERS.find((item) => item.match.test(pattern.label))?.guide ?? GENERIC
  }
  return PROVIDERS.find((item) => item.match.test(location))?.guide ?? GENERIC
}

export interface RotationGuidance {
  ruleId: string
  provider: ProviderGuide
  /** Always stated: removing a value from a file or a report does not make it safe. */
  redactionDoesNotRevoke: true
  steps: string[]
}

/** Practical follow-up for one exposed credential. Nothing here fetches, calls or tests the credential. */
export function rotationGuidance(ruleId: string, location?: string): RotationGuidance | null {
  if (!isCredentialRule(ruleId)) return null
  const provider = providerFor(location)
  return {
    ruleId,
    provider,
    redactionDoesNotRevoke: true,
    steps: [
      'Treat the value as exposed. Redacting or removing it from this file, or from a report, does not revoke it: a copy may already exist in a clone, a backup or a chat.',
      ...provider.steps,
      'Replace the value in the collection with a variable and keep the new credential in a secret store or an unshared environment.',
      'Scan again to confirm the file no longer contains it, then record the rotation here. PostScope cannot see whether the credential was revoked.',
    ],
  }
}

export const ROTATION_STATES = ['acknowledged', 'rotated'] as const
export type RotationState = (typeof ROTATION_STATES)[number]

export function isRotationState(value: unknown): value is RotationState {
  return typeof value === 'string' && (ROTATION_STATES as readonly string[]).includes(value)
}

const MAX_NOTE = 500
const MAX_REFERENCE = 200

/**
 * Validates a rotation record. It holds a state, an optional note and an optional reference to where the rotation is
 * documented (a ticket, a change record). Text that looks like a credential is refused, so the record can never become a
 * second place a secret is stored.
 */
export function validateRotationInput(input: unknown): { state: RotationState; note?: string; reference?: string } | { problem: string } {
  if (!input || typeof input !== 'object') return { problem: 'The request must be an object.' }
  const { state, note, reference } = input as Record<string, unknown>
  if (!isRotationState(state)) return { problem: `state must be one of ${ROTATION_STATES.join(', ')}.` }
  const text = (value: unknown, name: string, max: number): string | undefined | { problem: string } => {
    if (value === undefined || value === null || value === '') return undefined
    if (typeof value !== 'string' || value.length > max) return { problem: `${name} must be text of at most ${max} characters.` }
    if (containsSecretPattern(value) || /\b[A-Za-z0-9+/_-]{40,}\b/.test(value))
      return { problem: `${name} looks like it contains a credential. Describe where the rotation is documented, never the value.` }
    return value.trim()
  }
  const cleanNote = text(note, 'note', MAX_NOTE)
  if (typeof cleanNote === 'object') return cleanNote
  const cleanReference = text(reference, 'reference', MAX_REFERENCE)
  if (typeof cleanReference === 'object') return cleanReference
  if (state === 'rotated' && !cleanReference && !cleanNote)
    return { problem: 'A rotation needs a reference or a note saying where it is documented.' }
  return { state, ...(cleanNote ? { note: cleanNote } : {}), ...(cleanReference ? { reference: cleanReference } : {}) }
}
