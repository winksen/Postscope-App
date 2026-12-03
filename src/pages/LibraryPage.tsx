import { Fragment, useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { formatBytes, formatSavedAt } from '@/lib/collectionLibrary'
import {
  SignInRequiredError,
  listLibrary,
  listProjects,
  listRevisions,
  saveTags,
  ConflictError,
  type LibraryItem,
  type RevisionSummary,
  type TeamProject,
} from '@/lib/teamApi'
import { getSelectedProject, requestOpen, setSelectedProject } from '@/lib/teamProject'

interface LibraryPageProps {
  /** Where the analyzer lives, so opening a collection lands there. */
  analyzerPath: string
}

/** The team's entry point: find a saved collection by name or tag, see who imported it and open any revision. */
export function LibraryPage({ analyzerPath }: LibraryPageProps) {
  const navigate = useNavigate()
  const [projects, setProjects] = useState<TeamProject[] | null>(null)
  const [projectId, setProjectId] = useState<string>('')
  const [query, setQuery] = useState('')
  const [debounced, setDebounced] = useState('')
  const [tag, setTag] = useState('')
  const [latestOnly, setLatestOnly] = useState(true)
  const [items, setItems] = useState<LibraryItem[]>([])
  const [total, setTotal] = useState(0)
  const [next, setNext] = useState<string | null>(null)
  const [state, setState] = useState<'loading' | 'ready' | 'denied' | 'error'>('loading')
  const [message, setMessage] = useState<string | null>(null)
  const [signIn, setSignIn] = useState<string | null>(null)
  const [openHistory, setOpenHistory] = useState<string | null>(null)
  const [history, setHistory] = useState<RevisionSummary[]>([])
  const [editing, setEditing] = useState<string | null>(null)
  const [tagText, setTagText] = useState('')
  const [conflict, setConflict] = useState<{ item: LibraryItem; mine: string[]; current: ConflictError['current'] } | null>(null)
  const rows = useRef<(HTMLTableRowElement | null)[]>([])

  const fail = useCallback((error: unknown) => {
    if (error instanceof SignInRequiredError) setSignIn(error.loginUrl)
    else {
      setState(error instanceof Error && /not found|does not allow/i.test(error.message) ? 'denied' : 'error')
      setMessage(error instanceof Error ? error.message : 'The library could not be loaded.')
    }
  }, [])

  useEffect(() => {
    listProjects()
      .then((list) => {
        setProjects(list)
        const remembered = getSelectedProject()
        setProjectId(list.find((project) => project.id === remembered)?.id ?? list[0]?.id ?? '')
      })
      .catch(fail)
  }, [fail])

  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(query), 250)
    return () => window.clearTimeout(timer)
  }, [query])

  const load = useCallback(
    async (cursor: string | null) => {
      if (!projectId) return
      setSelectedProject(projectId)
      setState('loading')
      try {
        const page = await listLibrary({ q: debounced, tag, cursor, sort: 'saved', order: 'desc', latest: latestOnly })
        setItems((current) => (cursor ? [...current, ...page.collections] : page.collections))
        setTotal(page.total)
        setNext(page.nextCursor)
        setState('ready')
        setMessage(null)
      } catch (error) {
        fail(error)
      }
    },
    [projectId, debounced, tag, latestOnly, fail]
  )
  useEffect(() => {
    void load(null)
  }, [load])

  const open = (id: string) => {
    requestOpen(id)
    navigate(analyzerPath)
  }
  const toggleHistory = async (item: LibraryItem) => {
    if (openHistory === item.id) return setOpenHistory(null)
    try {
      setHistory((await listRevisions(item.id)).revisions)
      setOpenHistory(item.id)
    } catch (error) {
      fail(error)
    }
  }
  const onRowKey = (event: React.KeyboardEvent, index: number, item: LibraryItem) => {
    if (event.target instanceof HTMLInputElement) return
    if (event.key === 'ArrowDown') rows.current[Math.min(index + 1, items.length - 1)]?.focus()
    else if (event.key === 'ArrowUp') rows.current[Math.max(index - 1, 0)]?.focus()
    else if (event.key === 'Enter') open(item.id)
    else if (event.key === 'ArrowRight' || event.key === 'h') void toggleHistory(item)
    else if (event.key === 'ArrowLeft') setOpenHistory(null)
    else return
    event.preventDefault()
  }
  const submitTags = async (item: LibraryItem, version = item.version, mine?: string[]) => {
    const wanted =
      mine ??
      tagText
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean)
    try {
      await saveTags(item.id, wanted, version)
      setEditing(null)
      setConflict(null)
      setMessage(null)
      void load(null)
    } catch (error) {
      if (error instanceof ConflictError) setConflict({ item, mine: wanted, current: error.current })
      else setMessage(error instanceof Error ? error.message : 'Tags were not saved.')
    }
  }

  const current = projects?.find((project) => project.id === projectId)
  const canTag = current?.role !== null && current?.role !== 'viewer'

  if (signIn)
    return (
      <main className="mx-auto max-w-2xl p-8">
        <h1 className="text-2xl font-semibold">Project library</h1>
        <p className="mt-4 text-muted-foreground">Sign in to see your team's collections.</p>
        <Button className="mt-4" onClick={() => window.location.assign(signIn)}>
          Sign in
        </Button>
      </main>
    )

  return (
    <main className="mx-auto max-w-5xl space-y-6 p-8">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-2xl font-semibold">Project library</h1>
        <nav className="flex gap-4 text-sm">
          <a className="underline" href={analyzerPath}>
            Analyzer
          </a>
          <a className="underline" href="/team">
            Team access
          </a>
        </nav>
      </header>
      {projects && projects.length === 0 ? (
        <Card>
          <CardHeader>
            <CardTitle>No project yet</CardTitle>
            <CardDescription>
              You are not a member of any project. Ask a project administrator to add you, then reload this page.
            </CardDescription>
          </CardHeader>
        </Card>
      ) : (
        <Card>
          <CardHeader>
            <CardTitle>{current?.name ?? 'Collections'}</CardTitle>
            <CardDescription>
              Arrow keys move between rows, Enter opens the latest revision, the right arrow shows the revision history.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="flex flex-wrap items-end gap-3">
              <label className="text-sm">
                Project
                <select
                  className="mt-1 block rounded-md border bg-background p-2"
                  value={projectId}
                  onChange={(event) => setProjectId(event.target.value)}
                >
                  {(projects ?? []).map((project) => (
                    <option key={project.id} value={project.id}>
                      {project.name}
                    </option>
                  ))}
                </select>
              </label>
              <Input
                aria-label="Search collections by name"
                className="w-64"
                placeholder="Search by name"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
              <Input
                aria-label="Filter by tag"
                className="w-40"
                placeholder="Tag"
                value={tag}
                onChange={(event) => setTag(event.target.value.trim().toLowerCase())}
              />
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={latestOnly} onChange={(event) => setLatestOnly(event.target.checked)} />
                Latest revisions only
              </label>
            </div>

            {conflict && (
              <div role="alert" className="space-y-2 rounded-md border p-3 text-sm">
                <p>
                  Someone else changed {conflict.current.name ?? 'this collection'} first. Its tags are now{' '}
                  {(conflict.current.tags ?? []).join(', ') || 'none'}; you were saving {conflict.mine.join(', ') || 'none'}.
                </p>
                <div className="flex gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      setConflict(null)
                      setEditing(null)
                      void load(null)
                    }}
                  >
                    Reload and discard mine
                  </Button>
                  <Button size="sm" onClick={() => void submitTags(conflict.item, conflict.current.version, conflict.mine)}>
                    Save my tags anyway
                  </Button>
                </div>
              </div>
            )}

            {state === 'denied' && (
              <p role="alert" className="text-sm">
                You do not have access to this project. Choose another project or ask a project administrator to add you.
              </p>
            )}
            {state === 'error' && (
              <p role="alert" className="text-sm">
                {message}{' '}
                <Button size="sm" variant="outline" onClick={() => void load(null)}>
                  Try again
                </Button>
              </p>
            )}
            {state === 'loading' && items.length === 0 && <p role="status">Loading collections...</p>}
            {state === 'ready' && items.length === 0 && (
              <p role="status" className="text-sm text-muted-foreground">
                {debounced || tag
                  ? 'No collection matches. Clear the search or the tag.'
                  : 'This project has no saved collection yet. Analyze a collection and save it to the team library.'}
              </p>
            )}

            {items.length > 0 && (
              <>
                <p className="text-sm text-muted-foreground" aria-live="polite">
                  {total} collection{total === 1 ? '' : 's'}
                </p>
                <table className="w-full text-left text-sm">
                  <thead>
                    <tr>
                      <th scope="col">Name</th>
                      <th scope="col">Tags</th>
                      <th scope="col">Imported by</th>
                      <th scope="col">Revision</th>
                      <th scope="col">Saved</th>
                      <th scope="col">Size</th>
                      <th scope="col">
                        <span className="sr-only">Actions</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {items.map((item, index) => (
                      <Fragment key={item.id}>
                        <tr
                          ref={(element) => {
                            rows.current[index] = element
                          }}
                          tabIndex={index === 0 ? 0 : -1}
                          className="border-t focus:bg-muted focus:outline-none focus-visible:ring-2"
                          onKeyDown={(event) => onRowKey(event, index, item)}
                          aria-label={`${item.name}, revision ${item.revision ?? 1}`}
                        >
                          <td className="py-2 font-medium">{item.name}</td>
                          <td>
                            {editing === item.id ? (
                              <Input
                                aria-label="Tags, separated by commas"
                                value={tagText}
                                onChange={(event) => setTagText(event.target.value)}
                                onKeyDown={(event) => event.key === 'Enter' && void submitTags(item)}
                              />
                            ) : (
                              (item.tags ?? []).join(', ') || 'none'
                            )}
                          </td>
                          <td>{item.importedBy ?? 'unknown'}</td>
                          <td>{item.revision ? `${item.revision} of ${item.revisions}` : '1'}</td>
                          <td>{formatSavedAt(item.savedAt)}</td>
                          <td>{formatBytes(item.sizeBytes)}</td>
                          <td className="space-x-2 whitespace-nowrap">
                            <Button size="sm" onClick={() => open(item.id)}>
                              Open
                            </Button>
                            <Button
                              size="sm"
                              variant="outline"
                              onClick={() => void toggleHistory(item)}
                              aria-expanded={openHistory === item.id}
                            >
                              History
                            </Button>
                            {canTag &&
                              (editing === item.id ? (
                                <Button size="sm" variant="outline" onClick={() => void submitTags(item)}>
                                  Save tags
                                </Button>
                              ) : (
                                <Button
                                  size="sm"
                                  variant="outline"
                                  onClick={() => {
                                    setEditing(item.id)
                                    setTagText((item.tags ?? []).join(', '))
                                  }}
                                >
                                  Tags
                                </Button>
                              ))}
                          </td>
                        </tr>
                        {openHistory === item.id && (
                          <tr key={`${item.id}-history`}>
                            <td colSpan={7} className="bg-muted/40 p-3">
                              <ol className="space-y-1">
                                {history.map((revision) => (
                                  <li key={revision.id} className="flex flex-wrap items-center gap-3">
                                    <span>
                                      Revision {revision.seq}: {formatSavedAt(revision.savedAt)} by {revision.importedBy}, from{' '}
                                      {revision.source.kind}
                                      {revision.source.path ? ` ${revision.source.path}` : ''}, engine {revision.engineVersion}
                                      {revision.environments.length
                                        ? `, environments ${revision.environments.map((env) => env.name).join(', ')}`
                                        : ''}
                                    </span>
                                    <Button size="sm" variant="outline" onClick={() => open(revision.id)}>
                                      Open revision {revision.seq}
                                    </Button>
                                  </li>
                                ))}
                              </ol>
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    ))}
                  </tbody>
                </table>
                {next && (
                  <Button variant="outline" onClick={() => void load(next)}>
                    Load more
                  </Button>
                )}
              </>
            )}
            {message && state === 'ready' && (
              <p role="status" className="text-sm">
                {message}
              </p>
            )}
          </CardContent>
        </Card>
      )}
    </main>
  )
}
