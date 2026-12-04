/**
 * How far a CI submission can be believed. An ordinary service token proves that someone with the secret sent the
 * document, not what ran, where or on which commit, so such a submission is `unverified`. A result is `verified` only when
 * it carries a valid signature from a key the operator controls AND names the repository, branch, workflow and policy the
 * project configured, on a recent run. Only a verified result may satisfy an approval requirement.
 */
export type CiTrust = 'unverified' | 'verified'

export const UNVERIFIED_REASON =
  'Sent with a service token. The token proves the sender holds the secret; it does not prove which repository, commit or workflow produced the result.'

export function satisfiesTrustedGate(trust: CiTrust): boolean {
  return trust === 'verified'
}

export const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{8,100}$/

/** How old a run may be when it arrives and still count as the current state of the code. */
export const MAX_RUN_AGE_MS = 24 * 3_600_000
/** Clock skew tolerated for a run that claims to have started in the future. */
export const MAX_FUTURE_SKEW_MS = 5 * 60_000

export interface TrustBinding {
  repository: string
  /** Full ref names such as `refs/heads/main`. */
  refs: string[]
  workflow?: string
}

const SAFE = /^[A-Za-z0-9._/@:-]{1,200}$/

export function validateBinding(input: unknown): TrustBinding | { problem: string } {
  if (!input || typeof input !== 'object') return { problem: 'The request must be an object.' }
  const { repository, refs, workflow } = input as Record<string, unknown>
  if (typeof repository !== 'string' || !SAFE.test(repository))
    return { problem: 'repository must be letters, digits and . _ / @ : - (up to 200 characters).' }
  if (
    !Array.isArray(refs) ||
    refs.length === 0 ||
    refs.length > 20 ||
    !refs.every((ref) => typeof ref === 'string' && /^refs\/[A-Za-z0-9._/-]{1,150}$/.test(ref))
  )
    return { problem: 'refs must list 1 to 20 full ref names such as refs/heads/main.' }
  if (workflow !== undefined && (typeof workflow !== 'string' || !SAFE.test(workflow)))
    return { problem: 'workflow must be letters, digits and . _ / @ : -.' }
  return { repository, refs: [...new Set(refs as string[])], ...(workflow ? { workflow } : {}) }
}

export interface TrustInput {
  binding: TrustBinding | null
  /** Whether a signature was presented and matched a key of this project. */
  signatureValid: boolean
  run: { repository?: string; ref?: string; commit?: string; workflow?: string; startedAt?: string }
  policyDigest: string
  /** Digest of the policy the project has published, or `none`. */
  activePolicyDigest: string
  now: number
}

/** The trust level and every reason it is not `verified`. The answer depends only on server side facts and the signed document. */
export function evaluateTrust(input: TrustInput): { trust: CiTrust; reasons: string[] } {
  const reasons: string[] = []
  if (!input.signatureValid) reasons.push('The result is not signed with a key this project trusts.')
  if (!input.binding) reasons.push('The project has no trusted source configured.')
  else {
    if (input.run.repository !== input.binding.repository) reasons.push('The repository is not the one this project trusts.')
    if (!input.run.ref || !input.binding.refs.includes(input.run.ref)) reasons.push('The branch is not one this project trusts.')
    if (input.binding.workflow && input.run.workflow !== input.binding.workflow)
      reasons.push('The workflow is not the one this project trusts.')
  }
  if (!input.run.commit) reasons.push('The result names no commit.')
  const started = input.run.startedAt ? Date.parse(input.run.startedAt) : Number.NaN
  if (Number.isNaN(started)) reasons.push('The result does not say when the run started.')
  else if (input.now - started > MAX_RUN_AGE_MS) reasons.push('The run is older than 24 hours, so it may not describe the current code.')
  else if (started - input.now > MAX_FUTURE_SKEW_MS) reasons.push('The run claims to have started in the future.')
  if (input.activePolicyDigest !== 'none' && input.policyDigest !== input.activePolicyDigest)
    reasons.push('The scan used a policy other than the one the project published.')
  return reasons.length === 0 ? { trust: 'verified', reasons: [] } : { trust: 'unverified', reasons }
}
