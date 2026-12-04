import { FAKE } from '../fixtures'

/**
 * A reviewed detection quality corpus. Every case is synthetic: values are built at runtime from the fake sentinels in
 * `tests/fixtures.ts`, hosts use reserved example domains, and no real credential or customer data is included.
 *
 * Expectations are written by a reviewer from what a competent person would say about the example, not from what the
 * detector currently does. `expect` lists rules that should report, `forbid` lists rules that should stay quiet, and every
 * negative example records why it is not a finding. Cases where the detector disagrees stay in the corpus and count against it.
 *
 * The results describe this corpus only. They are not a detection rate for any population of real collections.
 */
export type InputLocation =
  'header' | 'query' | 'body' | 'url' | 'auth-block' | 'script' | 'collection-variable' | 'saved-response' | 'structure' | 'workflow'
export type Platform = 'generic' | 'okta' | 'entra' | 'keycloak' | 'auth0' | 'scim' | 'vault'

export interface CorpusCase {
  id: string
  location: InputLocation
  platform: Platform
  description: string
  collection: () => Record<string, unknown>
  expect: string[]
  forbid: string[]
  /** For a negative example: why the listed rules are not findings. */
  rationale?: string
}

const SCHEMA = 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json'
const request = (name: string, req: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  name,
  request: { method: 'GET', description: `${name}.`, ...req },
  ...extra,
})
const collection = (name: string, item: unknown[], extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  info: { name, description: 'Synthetic corpus case.', schema: SCHEMA },
  item,
  ...extra,
})
const bearerAuth = { type: 'bearer', bearer: [{ key: 'token', value: '{{token}}', type: 'string' }] }
const withAuth = (name: string, req: Record<string, unknown>) =>
  collection(name, [request(name, req)], {
    auth: bearerAuth,
    variable: [
      { key: 'baseUrl', value: 'https://api.example.com' },
      { key: 'token', value: '' },
    ],
  })

export const CORPUS: CorpusCase[] = [
  // Positives: literals by input location.
  {
    id: 'header-bearer-literal',
    location: 'header',
    platform: 'generic',
    description: 'A literal bearer token in an Authorization header.',
    collection: () =>
      withAuth('Header literal', { url: '{{baseUrl}}/me', header: [{ key: 'Authorization', value: `Bearer ${FAKE.bearer}` }] }),
    expect: ['HARDCODED_TOKEN'],
    forbid: [],
  },
  {
    id: 'header-api-key-literal',
    location: 'header',
    platform: 'generic',
    description: 'A literal key in an X-API-Key header.',
    collection: () => withAuth('Api key', { url: '{{baseUrl}}/items', header: [{ key: 'X-API-Key', value: FAKE.apiKey }] }),
    expect: ['HARDCODED_API_KEY'],
    forbid: [],
  },
  {
    id: 'query-token-literal',
    location: 'query',
    platform: 'generic',
    description: 'A token passed in the query string.',
    collection: () =>
      withAuth('Query token', {
        url: {
          raw: `{{baseUrl}}/items?access_token=${FAKE.refreshToken}`,
          host: ['{{baseUrl}}'],
          path: ['items'],
          query: [{ key: 'access_token', value: FAKE.refreshToken }],
        },
      }),
    expect: ['SECRET_IN_QUERY'],
    forbid: [],
  },
  {
    id: 'body-password-literal',
    location: 'body',
    platform: 'generic',
    description: 'A literal password in a JSON body.',
    collection: () =>
      withAuth('Login', {
        method: 'POST',
        url: '{{baseUrl}}/login',
        body: { mode: 'raw', raw: JSON.stringify({ username: 'svc', password: FAKE.password }) },
      }),
    expect: ['HARDCODED_PASSWORD'],
    forbid: [],
  },
  {
    id: 'url-credentials',
    location: 'url',
    platform: 'generic',
    description: 'Credentials embedded in a URL.',
    collection: () => withAuth('Url creds', { url: `https://svc:${FAKE.password}@api.example.com/items` }),
    expect: ['CREDENTIALS_IN_URL'],
    forbid: [],
  },
  {
    id: 'basic-auth-literal',
    location: 'auth-block',
    platform: 'generic',
    description: 'Literal basic auth credentials in a request auth block.',
    collection: () =>
      collection('Basic', [
        request('Basic', {
          url: 'https://api.example.com/items',
          auth: {
            type: 'basic',
            basic: [
              { key: 'username', value: 'svc' },
              { key: 'password', value: FAKE.password },
            ],
          },
        }),
      ]),
    expect: ['BASIC_AUTH_PLAINTEXT'],
    forbid: [],
  },
  {
    id: 'script-sets-secret',
    location: 'script',
    platform: 'generic',
    description: 'A pre-request script assigns a literal secret.',
    collection: () =>
      collection('Script', [
        request(
          'Script',
          { url: 'https://api.example.com/items' },
          { event: [{ listen: 'prerequest', script: { exec: [`pm.environment.set("accessToken", "${FAKE.refreshToken}")`] } }] }
        ),
      ]),
    expect: ['SECRET_IN_SCRIPT'],
    forbid: [],
  },
  {
    id: 'collection-variable-secret',
    location: 'collection-variable',
    platform: 'generic',
    description: 'A client secret stored as a collection variable value.',
    collection: () =>
      collection('Variables', [request('Items', { url: '{{baseUrl}}/items' })], {
        variable: [
          { key: 'baseUrl', value: 'https://api.example.com' },
          { key: 'clientSecret', value: FAKE.clientSecret },
        ],
      }),
    expect: ['SECRET_IN_COLLECTION_VARIABLE'],
    forbid: [],
  },
  {
    id: 'saved-response-token',
    location: 'saved-response',
    platform: 'generic',
    description: 'A saved example response that contains a live looking token.',
    collection: () =>
      collection('Saved', [
        request(
          'Token',
          { method: 'POST', url: 'https://api.example.com/token' },
          {
            response: [
              { name: 'ok', code: 200, status: 'OK', body: JSON.stringify({ access_token: FAKE.githubToken, token_type: 'bearer' }) },
            ],
          }
        ),
      ]),
    expect: ['SECRET_IN_SAVED_RESPONSE'],
    forbid: [],
  },
  {
    id: 'known-provider-key',
    location: 'header',
    platform: 'generic',
    description: 'A provider shaped access key id next to a header name that does not mark it as a credential.',
    collection: () => withAuth('Provider key', { url: '{{baseUrl}}/s3', header: [{ key: 'X-Trace', value: FAKE.awsKeyId }] }),
    expect: ['KNOWN_SECRET_PATTERN'],
    forbid: [],
  },
  {
    id: 'insecure-transport',
    location: 'url',
    platform: 'generic',
    description: 'A plain HTTP request to a non-local host.',
    collection: () => withAuth('Http', { url: 'http://api.example.com/items' }),
    expect: ['INSECURE_HTTP'],
    forbid: [],
  },
  {
    id: 'tls-verification-off',
    location: 'structure',
    platform: 'generic',
    description: 'Certificate verification switched off for the collection.',
    collection: () => ({ ...withAuth('Tls', { url: '{{baseUrl}}/items' }), protocolProfileBehavior: { strictSSL: false } }),
    expect: ['TLS_VERIFICATION_DISABLED'],
    forbid: [],
  },
  {
    id: 'missing-auth-request',
    location: 'workflow',
    platform: 'generic',
    description: 'A state changing request with no authentication anywhere in scope.',
    collection: () => collection('No auth', [request('Delete', { method: 'DELETE', url: 'https://api.example.com/items/1' })]),
    expect: ['MISSING_AUTH'],
    forbid: [],
  },
  {
    id: 'get-with-body',
    location: 'structure',
    platform: 'generic',
    description: 'A GET request that carries a body.',
    collection: () => withAuth('Get body', { method: 'GET', url: '{{baseUrl}}/items', body: { mode: 'raw', raw: '{"q":"x"}' } }),
    expect: ['GET_WITH_BODY'],
    forbid: [],
  },
  // Negatives: shapes that look like findings and are not.
  {
    id: 'variable-references',
    location: 'header',
    platform: 'generic',
    description: 'Credentials supplied through variable references.',
    collection: () =>
      withAuth('Variables', {
        url: '{{baseUrl}}/me',
        header: [
          { key: 'Authorization', value: 'Bearer {{token}}' },
          { key: 'X-API-Key', value: '{{apiKey}}' },
        ],
      }),
    expect: [],
    forbid: ['HARDCODED_TOKEN', 'HARDCODED_API_KEY', 'HARDCODED_AUTH_CREDENTIAL', 'KNOWN_SECRET_PATTERN'],
    rationale: 'Both values are variable references resolved at run time; no literal is stored in the file.',
  },
  {
    id: 'placeholder-values',
    location: 'body',
    platform: 'generic',
    description: 'Obvious placeholders where a password would go.',
    collection: () =>
      withAuth('Placeholders', {
        method: 'POST',
        url: '{{baseUrl}}/login',
        body: { mode: 'raw', raw: JSON.stringify({ username: 'user', password: '<your-password>' }) },
      }),
    expect: [],
    forbid: ['HARDCODED_PASSWORD', 'HARDCODED_SECRET'],
    rationale: 'An angle bracket placeholder documents a field and holds no credential.',
  },
  {
    id: 'pagination-token',
    location: 'query',
    platform: 'generic',
    description: 'A pagination cursor passed as nextPageToken.',
    collection: () =>
      withAuth('Paging', {
        url: {
          raw: '{{baseUrl}}/items?nextPageToken=CAESBggAEAEYAg',
          host: ['{{baseUrl}}'],
          path: ['items'],
          query: [{ key: 'nextPageToken', value: 'CAESBggAEAEYAg' }],
        },
      }),
    expect: [],
    forbid: ['SECRET_IN_QUERY'],
    rationale: 'A page cursor is an opaque position, not a credential, even though its name contains "token".',
  },
  {
    id: 'https-example-host',
    location: 'url',
    platform: 'generic',
    description: 'An https request and a localhost http request.',
    collection: () => withAuth('Transport', { url: 'https://api.example.com/items' }),
    expect: [],
    forbid: ['INSECURE_HTTP', 'TLS_VERIFICATION_DISABLED'],
    rationale: 'Transport is encrypted and certificate verification is on.',
  },
  {
    id: 'authenticated-collection',
    location: 'workflow',
    platform: 'generic',
    description: 'A request covered by collection level bearer auth.',
    collection: () => withAuth('Covered', { method: 'DELETE', url: '{{baseUrl}}/items/1' }),
    expect: [],
    forbid: ['MISSING_AUTH', 'INCONSISTENT_AUTH'],
    rationale: 'Authentication is declared at the collection and inherited by the request.',
  },
  {
    id: 'empty-secret-variable',
    location: 'collection-variable',
    platform: 'generic',
    description: 'A secret named variable with an empty value.',
    collection: () =>
      collection('Empty', [request('Items', { url: '{{baseUrl}}/items' })], {
        auth: bearerAuth,
        variable: [
          { key: 'baseUrl', value: 'https://api.example.com' },
          { key: 'clientSecret', value: '' },
        ],
      }),
    expect: [],
    forbid: ['SECRET_IN_COLLECTION_VARIABLE'],
    rationale: 'The variable is declared without a value; the secret is supplied elsewhere.',
  },
  {
    id: 'script-reads-variable',
    location: 'script',
    platform: 'generic',
    description: 'A script that reads a secret from an environment variable.',
    collection: () =>
      collection(
        'Reads',
        [
          request(
            'Reads',
            { url: 'https://api.example.com/items' },
            {
              event: [
                {
                  listen: 'prerequest',
                  script: {
                    exec: [
                      'const token = pm.environment.get("accessToken")',
                      'pm.request.headers.add({ key: "Authorization", value: "Bearer " + token })',
                    ],
                  },
                },
              ],
            }
          ),
        ],
        { auth: bearerAuth }
      ),
    expect: [],
    forbid: ['SECRET_IN_SCRIPT', 'HARDCODED_TOKEN'],
    rationale: 'The token is read at run time from the environment; the script stores no literal.',
  },
  {
    id: 'script-alias-secret',
    location: 'script',
    platform: 'generic',
    description: 'A literal secret stored in a constant and assigned through an alias.',
    collection: () =>
      collection('Alias', [
        request(
          'Alias',
          { url: 'https://api.example.com/items' },
          {
            event: [
              {
                listen: 'prerequest',
                script: { exec: [`const seed = '${FAKE.refreshToken}'`, 'const alias = seed', "pm.environment.set('accessToken', alias)"] },
              },
            ],
          }
        ),
      ]),
    expect: ['SECRET_IN_SCRIPT'],
    forbid: [],
  },
  {
    id: 'script-dynamic-value',
    location: 'script',
    platform: 'generic',
    description: 'A script that builds a header from a value fetched at run time.',
    collection: () =>
      collection(
        'Dynamic',
        [
          request(
            'Dynamic',
            { url: 'https://api.example.com/items' },
            {
              event: [
                {
                  listen: 'prerequest',
                  script: {
                    exec: [
                      "const t = 'Bearer ' + pm.environment.get('token')",
                      "pm.request.headers.add({ key: 'Authorization', value: t })",
                    ],
                  },
                },
              ],
            }
          ),
        ],
        { auth: bearerAuth }
      ),
    expect: [],
    forbid: ['SECRET_IN_SCRIPT', 'HARDCODED_TOKEN'],
    rationale: 'The token is read from the environment at run time; the script only concatenates a scheme with an unknown value.',
  },
  // Identity platforms.
  {
    id: 'okta-implicit-grant',
    location: 'auth-block',
    platform: 'okta',
    description: 'An OAuth 2.0 helper using the implicit grant against an Okta style authorization server.',
    collection: () =>
      collection('Okta implicit', [
        request('Authorize', {
          url: 'https://example.okta.com/oauth2/default/v1/authorize',
          auth: {
            type: 'oauth2',
            oauth2: [
              { key: 'grant_type', value: 'implicit' },
              { key: 'authUrl', value: 'https://example.okta.com/oauth2/default/v1/authorize' },
              { key: 'clientId', value: '{{clientId}}' },
            ],
          },
        }),
      ]),
    expect: ['OAUTH_IMPLICIT_GRANT'],
    forbid: [],
  },
  {
    id: 'entra-pkce-code-flow',
    location: 'auth-block',
    platform: 'entra',
    description: 'An authorization code flow with PKCE S256 and a state value.',
    collection: () =>
      collection('Entra code', [
        request('Authorize', {
          url: 'https://login.example.com/tenant/oauth2/v2.0/authorize',
          auth: {
            type: 'oauth2',
            oauth2: [
              { key: 'grant_type', value: 'authorization_code_with_pkce' },
              { key: 'challengeAlgorithm', value: 'S256' },
              { key: 'state', value: '{{state}}' },
              { key: 'authUrl', value: 'https://login.example.com/tenant/oauth2/v2.0/authorize' },
              { key: 'clientId', value: '{{clientId}}' },
            ],
          },
        }),
      ]),
    expect: [],
    forbid: ['OAUTH_IMPLICIT_GRANT', 'OAUTH_PKCE_MISSING', 'OAUTH_PKCE_PLAIN', 'OAUTH_STATE_MISSING'],
    rationale: 'The flow uses the code grant with S256 PKCE and a state value, which is the recommended shape.',
  },
  {
    id: 'keycloak-password-grant',
    location: 'body',
    platform: 'keycloak',
    description: 'A token request using the resource owner password grant.',
    collection: () =>
      withAuth('Keycloak password', {
        method: 'POST',
        url: 'https://sso.example.com/realms/demo/protocol/openid-connect/token',
        body: {
          mode: 'urlencoded',
          urlencoded: [
            { key: 'grant_type', value: 'password' },
            { key: 'client_id', value: '{{clientId}}' },
            { key: 'username', value: '{{user}}' },
            { key: 'password', value: '{{pass}}' },
          ],
        },
      }),
    expect: ['OAUTH_PASSWORD_GRANT'],
    forbid: ['HARDCODED_PASSWORD'],
    rationale: 'The grant type is risky, but the credentials are variable references, so no literal password is stored.',
  },
  {
    id: 'scim-bulk-delete',
    location: 'workflow',
    platform: 'scim',
    description: 'A SCIM bulk request that deletes many users at once.',
    collection: () =>
      withAuth('SCIM bulk', {
        method: 'POST',
        url: 'https://idp.example.com/scim/v2/Bulk',
        body: {
          mode: 'raw',
          raw: JSON.stringify({
            schemas: ['urn:ietf:params:scim:api:messages:2.0:BulkRequest'],
            Operations: [
              { method: 'DELETE', path: '/Users/1' },
              { method: 'DELETE', path: '/Users/2' },
              { method: 'DELETE', path: '/Users/3' },
            ],
          }),
        },
      }),
    expect: ['SCIM_BULK_DESTRUCTIVE'],
    forbid: [],
  },
  {
    id: 'vault-token-literal',
    location: 'header',
    platform: 'vault',
    description: 'A literal Vault token in the X-Vault-Token header.',
    collection: () =>
      withAuth('Vault', {
        url: 'https://vault.example.com/v1/secret/data/app',
        header: [{ key: 'X-Vault-Token', value: ['hvs', '.', 'CAESIJlU5nQ0u2wXyZ1aB2cD3eF4gH5iJ6kL7mN8oP9qR0sT'].join('') }],
      }),
    expect: ['PAM_VAULT_TOKEN_LITERAL'],
    forbid: [],
  },
  {
    id: 'auth0-variable-token',
    location: 'header',
    platform: 'auth0',
    description: 'A management API call that takes its token from a variable.',
    collection: () =>
      withAuth('Auth0', {
        url: 'https://tenant.example.auth0.com/api/v2/users',
        header: [{ key: 'Authorization', value: 'Bearer {{mgmtToken}}' }],
      }),
    expect: [],
    forbid: ['HARDCODED_TOKEN', 'PAM_VAULT_TOKEN_LITERAL', 'JWT_SENSITIVE_CLAIMS'],
    rationale: 'The token is a run time variable; no token text is present in the export.',
  },
]
