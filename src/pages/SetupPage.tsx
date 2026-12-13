import { useMemo, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { downloadTextFile } from '@/lib/download'
import { checkAnswers, GATES, planSetup, PLATFORMS, type Gate, type Platform, type SetupAnswers } from '@/lib/onboarding'

const SELECT = 'h-9 w-full rounded-md border border-input bg-background px-3 text-sm'

/** CI and policy setup for one project: preview the files, then download them. No secret is asked for. */
export function SetupPage({ appVersion }: { appVersion: string }) {
  const [answers, setAnswers] = useState<SetupAnswers>({
    platform: 'github',
    path: 'collections',
    gate: 'critical',
    codeScanning: true,
    version: `v${/^\d+\.\d+\.\d+$/.test(appVersion) ? appVersion : '0.5.38'}`,
  })
  const set = (change: Partial<SetupAnswers>) => setAnswers((previous) => ({ ...previous, ...change }))
  const errors = checkAnswers(answers)
  const plan = useMemo(() => (checkAnswers(answers).length ? null : planSetup(answers)), [answers])

  return (
    <main className="mx-auto max-w-4xl space-y-6 p-8">
      <h1 className="text-2xl font-semibold">Set up PostScope in CI</h1>
      <div className="grid gap-4 sm:grid-cols-3">
        <label className="space-y-1 text-sm font-medium">
          Platform
          <select className={SELECT} value={answers.platform} onChange={(e) => set({ platform: e.target.value as Platform })}>
            {PLATFORMS.map((platform) => (
              <option key={platform}>{platform}</option>
            ))}
          </select>
        </label>
        <label className="space-y-1 text-sm font-medium" htmlFor="setup-path">
          Collections folder
          <Input id="setup-path" value={answers.path} onChange={(e) => set({ path: e.target.value })} />
        </label>
        <label className="space-y-1 text-sm font-medium">
          Fail on
          <select className={SELECT} value={answers.gate} onChange={(e) => set({ gate: e.target.value as Gate })}>
            {GATES.map((gate) => (
              <option key={gate}>{gate}</option>
            ))}
          </select>
        </label>
      </div>
      {answers.platform === 'github' && (
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={answers.codeScanning} onChange={(e) => set({ codeScanning: e.target.checked })} />
          Code scanning is available (public repository or GitHub Advanced Security)
        </label>
      )}
      {errors.length > 0 && (
        <p role="alert" className="text-sm text-destructive">
          {errors.join('; ')}
        </p>
      )}
      {plan && (
        <>
          <p className="text-sm">
            Permissions: {plan.permissions.join(', ')}. Secrets: {plan.secrets.join(', ') || 'none needed'}. {plan.notes.join(' ')}
          </p>
          {plan.files.map((file) => (
            <Card key={file.path}>
              <CardHeader className="flex-row items-center justify-between space-y-0">
                <CardTitle className="text-base">{file.path}</CardTitle>
                <Button
                  variant="outline"
                  onClick={() => downloadTextFile(file.path.split('/').pop() as string, file.content, 'text/plain')}
                >
                  Download
                </Button>
              </CardHeader>
              <CardContent>
                <pre className="max-h-96 overflow-auto rounded-md bg-muted p-3 text-xs">{file.content}</pre>
              </CardContent>
            </Card>
          ))}
        </>
      )}
    </main>
  )
}
