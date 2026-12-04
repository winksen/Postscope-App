import { useEffect, useState } from 'react'
import { Link, useLocation, useNavigate } from 'react-router-dom'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { RECOVERY_STEPS, UNAVAILABLE_TITLE, parseReviewPath } from '@/lib/reviewLinks'
import { SignInRequiredError, resolveReviewLink } from '@/lib/teamApi'
import { requestOpen, setSelectedProject } from '@/lib/teamProject'

interface ReviewLinkPageProps {
  /** Where the analyzer lives, so an opened revision lands there. */
  analyzerPath: string
}

type State = { kind: 'checking' } | { kind: 'unavailable' } | { kind: 'sign-in'; loginUrl: string } | { kind: 'error' }

/**
 * Opens a shared review link. After sign in, the revision opens in the analyzer exactly as the sender saw it; when the
 * person has no access, or the revision is gone, the page says so in one way for every cause and offers recovery steps.
 */
export function ReviewLinkPage({ analyzerPath }: ReviewLinkPageProps) {
  const location = useLocation()
  const navigate = useNavigate()
  const [state, setState] = useState<State>({ kind: 'checking' })

  useEffect(() => {
    const link = parseReviewPath(location.pathname, location.search)
    if (!link) {
      setState({ kind: 'unavailable' })
      return
    }
    let cancelled = false
    resolveReviewLink(link.projectId, link.revisionId)
      .then((access) => {
        if (cancelled) return
        if (!access) return setState({ kind: 'unavailable' })
        setSelectedProject(link.projectId)
        requestOpen(link.revisionId)
        const target = link.finding ? `${analyzerPath.replace(/\/$/, '')}/security?finding=${link.finding}` : analyzerPath || '/'
        navigate(target, { replace: true })
      })
      .catch((error: unknown) => {
        if (cancelled) return
        if (error instanceof SignInRequiredError) setState({ kind: 'sign-in', loginUrl: error.loginUrl })
        else setState({ kind: 'error' })
      })
    return () => {
      cancelled = true
    }
  }, [analyzerPath, location.pathname, location.search, navigate])

  return (
    <main id="main-content" className="mx-auto flex min-h-screen max-w-xl items-center px-6">
      <Card className="w-full">
        {state.kind === 'checking' && (
          <CardHeader>
            <CardTitle>Opening review</CardTitle>
            <CardDescription role="status" aria-live="polite">
              Checking access to the shared review...
            </CardDescription>
          </CardHeader>
        )}
        {state.kind === 'sign-in' && (
          <>
            <CardHeader>
              <CardTitle>Sign in to open this review</CardTitle>
              <CardDescription>After you sign in you come straight back to the shared revision.</CardDescription>
            </CardHeader>
            <CardContent>
              <Button asChild>
                <a href={state.loginUrl}>Sign in</a>
              </Button>
            </CardContent>
          </>
        )}
        {state.kind === 'error' && (
          <>
            <CardHeader>
              <CardTitle>The review could not be checked</CardTitle>
              <CardDescription role="alert">The server did not answer. Try again in a moment.</CardDescription>
            </CardHeader>
            <CardContent>
              <Button onClick={() => window.location.reload()}>Try again</Button>
            </CardContent>
          </>
        )}
        {state.kind === 'unavailable' && (
          <>
            <CardHeader>
              <CardTitle>{UNAVAILABLE_TITLE}</CardTitle>
              <CardDescription role="alert">
                It may be wrong, you may not have access, or the revision may have been removed.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-3 text-sm">
              <ul className="list-disc space-y-1 pl-5">
                {RECOVERY_STEPS.map((step) => (
                  <li key={step}>{step}</li>
                ))}
              </ul>
              <Button asChild variant="secondary">
                <Link to="/library">Open the project library</Link>
              </Button>
            </CardContent>
          </>
        )}
      </Card>
    </main>
  )
}
