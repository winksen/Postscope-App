/**
 * Persistent review links (V0.4.35). A link names a project and a revision by their opaque ids, and optionally one rule.
 * It never contains a collection name, a request name, a location or any evidence, so it can be pasted into chat or a
 * ticket without leaking anything, and opening it always goes through the same access check as every other call.
 *
 *   /review/prj_<16 hex>/<revision uuid>?finding=RULE_ID
 */
export const PROJECT_ID = /^prj_[0-9a-f]{16}$/
export const REVISION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const RULE_ID = /^[A-Z][A-Z0-9_]{1,63}$/

export interface ReviewLink {
  projectId: string
  revisionId: string
  /** Rule of the finding to open. Occurrences are not addressable from a link: the person picks one after login. */
  finding?: string
}

export function isReviewLink(link: ReviewLink): boolean {
  return PROJECT_ID.test(link.projectId) && REVISION_ID.test(link.revisionId) && (link.finding === undefined || RULE_ID.test(link.finding))
}

/** The path for a link. Throws for anything that is not an opaque id, so a caller cannot put a name into a URL by mistake. */
export function buildReviewPath(link: ReviewLink): string {
  if (!isReviewLink(link)) throw new Error('A review link needs a project id, a revision id and optionally a rule id.')
  const base = `/review/${link.projectId}/${link.revisionId.toLowerCase()}`
  return link.finding ? `${base}?finding=${link.finding}` : base
}

/** Reads a review path. Anything else, including extra segments or unknown parameters, is not a review link. */
export function parseReviewPath(pathname: string, search = ''): ReviewLink | null {
  const match = pathname.match(/^\/review\/([^/]+)\/([^/]+)\/?$/)
  if (!match) return null
  const params = new URLSearchParams(search)
  for (const key of params.keys()) if (key !== 'finding') return null
  const finding = params.get('finding') ?? undefined
  const link: ReviewLink = { projectId: match[1], revisionId: match[2].toLowerCase(), ...(finding ? { finding } : {}) }
  return isReviewLink(link) ? link : null
}

/** What the person sees when a link cannot be opened. One message for every cause, so it cannot be used to probe. */
export const UNAVAILABLE_TITLE = 'This review link is not available'
export const RECOVERY_STEPS = [
  'Check that you are signed in with the account you use for PostScope.',
  'Ask the person who shared the link to add you to the project, or to share the link again.',
  'The collection may have been removed. Open your project library to find the current revision.',
] as const
