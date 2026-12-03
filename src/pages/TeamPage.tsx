import { useCallback, useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import {
  PROJECT_ROLES,
  SignInRequiredError,
  listMembers,
  listProjects,
  ConflictError,
  removeMember,
  setMember,
  type ProjectRole,
  type TeamMember,
  type TeamProject,
} from '@/lib/teamApi'

/** Team administration: who has which role in a project. Only project administrators can change anything. */
export function TeamPage() {
  const [projects, setProjects] = useState<TeamProject[]>([])
  const [projectId, setProjectId] = useState<string>('')
  const [members, setMembers] = useState<TeamMember[]>([])
  const [token, setToken] = useState<string | undefined>()
  const [pending, setPending] = useState<((token?: string) => Promise<void>) | null>(null)
  const [who, setWho] = useState('')
  const [kind, setKind] = useState<'subject' | 'group'>('subject')
  const [role, setRole] = useState<ProjectRole>('contributor')
  const [message, setMessage] = useState<string | null>(null)
  const [signIn, setSignIn] = useState<string | null>(null)

  const fail = useCallback((error: unknown) => {
    if (error instanceof SignInRequiredError) setSignIn(error.loginUrl)
    else setMessage(error instanceof Error ? error.message : 'Something went wrong.')
  }, [])

  useEffect(() => {
    listProjects()
      .then((list) => {
        setProjects(list)
        setProjectId((current) => current || list[0]?.id || '')
      })
      .catch(fail)
  }, [fail])

  const current = projects.find((project) => project.id === projectId)
  const isAdmin = current?.role === 'admin'

  const refresh = useCallback(() => {
    if (!projectId || !isAdmin) {
      setMembers([])
      setToken(undefined)
      return
    }
    listMembers(projectId)
      .then((result) => {
        setMembers(result.members)
        setToken(result.token)
      })
      .catch(fail)
  }, [projectId, isAdmin, fail])
  useEffect(refresh, [refresh])

  const act = async (task: (token?: string) => Promise<void>, done: string, useToken: string | undefined = token) => {
    setMessage(null)
    setPending(null)
    try {
      await task(useToken)
      setMessage(done)
      refresh()
    } catch (error) {
      if (error instanceof ConflictError) {
        // Someone changed the member list since this page loaded. Show the current list and let the person decide.
        setPending(() => async (fresh?: string) => act(task, done, fresh))
        setMessage('Someone else changed the members first. Reload to see their change, or apply yours again on top of it.')
        refresh()
      } else fail(error)
    }
  }
  const applyAgain = async () => {
    if (!pending || !projectId) return
    try {
      const latest = await listMembers(projectId)
      await pending(latest.token)
    } catch (error) {
      fail(error)
    }
  }

  if (signIn)
    return (
      <main className="mx-auto max-w-2xl p-8">
        <h1 className="text-2xl font-semibold">Team administration</h1>
        <p className="mt-4 text-muted-foreground">Sign in to manage project access.</p>
        <Button className="mt-4" onClick={() => window.location.assign(signIn)}>
          Sign in
        </Button>
      </main>
    )

  return (
    <main className="mx-auto max-w-4xl space-y-6 p-8">
      <h1 className="text-2xl font-semibold">Team administration</h1>
      <p className="text-sm">
        <a className="underline" href="/library">
          Project library
        </a>{' '}
        ·{' '}
        <a className="underline" href="/policy">
          Project policy
        </a>
      </p>
      {projects.length === 0 ? (
        <p className="text-muted-foreground">You are not a member of any project yet. Ask an administrator to add you.</p>
      ) : (
        <Card>
          <CardHeader>
            <CardTitle>Project access</CardTitle>
            <CardDescription>Roles apply to the whole project. Groups come from your identity provider.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <label className="block text-sm">
              Project
              <select
                className="mt-1 block w-full rounded-md border bg-background p-2"
                value={projectId}
                onChange={(event) => setProjectId(event.target.value)}
              >
                {projects.map((project) => (
                  <option key={project.id} value={project.id}>
                    {project.name} ({project.role ?? 'organization administrator'})
                  </option>
                ))}
              </select>
            </label>
            {!isAdmin ? (
              <p className="text-sm text-muted-foreground">Only project administrators can see and change members.</p>
            ) : (
              <>
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Person or group</TableHead>
                      <TableHead>Role</TableHead>
                      <TableHead />
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {members.map((member) => (
                      <TableRow key={member.group ? `g:${member.group}` : `u:${member.subject}`}>
                        <TableCell>{member.group ? `Group ${member.group}` : member.subject}</TableCell>
                        <TableCell>{member.role}</TableCell>
                        <TableCell>
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() =>
                              void act(
                                (token) =>
                                  removeMember(projectId, member.group ? { group: member.group } : { subject: member.subject }, token),
                                'Member removed.'
                              )
                            }
                          >
                            Remove
                          </Button>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
                <form
                  className="flex flex-wrap items-end gap-2"
                  onSubmit={(event) => {
                    event.preventDefault()
                    if (!who.trim()) return
                    void act(
                      (token) => setMember(projectId, kind === 'group' ? { group: who.trim() } : { subject: who.trim() }, role, token),
                      'Access saved.'
                    ).then(() => setWho(''))
                  }}
                >
                  <label className="text-sm">
                    Add
                    <select
                      className="mt-1 block rounded-md border bg-background p-2"
                      value={kind}
                      onChange={(event) => setKind(event.target.value as 'subject' | 'group')}
                    >
                      <option value="subject">Person (email)</option>
                      <option value="group">Group</option>
                    </select>
                  </label>
                  <Input
                    aria-label="Person or group"
                    className="w-64"
                    value={who}
                    onChange={(event) => setWho(event.target.value)}
                    placeholder={kind === 'group' ? 'engineering' : 'name@example.com'}
                  />
                  <label className="text-sm">
                    Role
                    <select
                      className="mt-1 block rounded-md border bg-background p-2"
                      value={role}
                      onChange={(event) => setRole(event.target.value as ProjectRole)}
                    >
                      {PROJECT_ROLES.map((item) => (
                        <option key={item}>{item}</option>
                      ))}
                    </select>
                  </label>
                  <Button type="submit">Save access</Button>
                </form>
              </>
            )}
            {message && (
              <p role="status" className="text-sm">
                {message}
              </p>
            )}
            {pending && (
              <div className="flex gap-2">
                <Button size="sm" variant="outline" onClick={() => setPending(null)}>
                  Keep their version
                </Button>
                <Button size="sm" onClick={() => void applyAgain()}>
                  Apply my change again
                </Button>
              </div>
            )}
          </CardContent>
        </Card>
      )}
    </main>
  )
}
