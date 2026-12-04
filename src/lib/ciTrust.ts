/**
 * How far a CI submission can be believed. An ordinary service token proves that someone with the secret sent the
 * document, not what ran, where or on which commit, so such a submission is `unverified`. Only a result that was bound to a
 * verified source can be `verified`, and only a verified result may satisfy an approval requirement.
 */
export type CiTrust = 'unverified' | 'verified'

export const UNVERIFIED_REASON =
  'Sent with a service token. The token proves the sender holds the secret; it does not prove which repository, commit or workflow produced the result.'

export function satisfiesTrustedGate(trust: CiTrust): boolean {
  return trust === 'verified'
}

export const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{8,100}$/
