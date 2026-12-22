import { useMemo, useState } from 'react'
import { DownloadSimple as Download, Wrench } from '@phosphor-icons/react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import type { Finding } from '../lib/auditor'
import type { ParsedCollection } from '../lib/parser'
import type { BrunoInputFile } from '../lib/bruno/collection'
import { parseBrunoCollection } from '../lib/bruno/collection'
import { locateFindings, planBrunoRepairs } from '../lib/bruno/evidence'
import { buildBrunoDownloads, downloadNames } from '../lib/bruno/repairDownloads'
import { downloadTextFile } from '../lib/download'

interface BrunoRepairPanelProps {
  files: readonly BrunoInputFile[]
  parsed: ParsedCollection
  findings: readonly Finding[]
}

const editKey = (edit: { file: string; line: number }) => `${edit.file}:${edit.line}`

/**
 * Repairs for a Bruno folder. PostScope never writes into the folder: each edit replaces one value on one line with a
 * variable, is checked before it is offered, and reaches the user as a downloaded copy of the changed .bru file.
 */
export function BrunoRepairPanel({ files, parsed, findings }: BrunoRepairPanelProps) {
  const plan = useMemo(() => {
    const { sourceMap } = parseBrunoCollection([...files])
    return planBrunoRepairs(files, locateFindings(files, sourceMap, parsed, findings))
  }, [files, parsed, findings])
  const [unchecked, setUnchecked] = useState<ReadonlySet<string>>(new Set())
  const selected = useMemo(() => plan.safe.filter((edit) => !unchecked.has(editKey(edit))), [plan, unchecked])
  const { changed, failed } = useMemo(() => buildBrunoDownloads(files, plan, selected), [files, plan, selected])
  const names = useMemo(() => downloadNames(changed.map((file) => file.path)), [changed])
  const renamed = changed.some((file) => names.get(file.path) !== file.path.split('/').pop())

  const toggle = (key: string, checked: boolean) =>
    setUnchecked((current) => {
      const next = new Set(current)
      if (checked) next.delete(key)
      else next.add(key)
      return next
    })

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Wrench className="h-5 w-5" aria-hidden />
            Verified edits
          </CardTitle>
          <CardDescription>
            Each edit replaces one value with a variable and changes nothing else in the file. Your folder is not modified: download the
            changed files and copy them over the originals.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {plan.safe.length === 0 ? (
            <p className="text-sm text-muted-foreground">No safe edits are available for this collection. See the manual steps below.</p>
          ) : (
            <ul className="divide-y rounded-lg border">
              {plan.safe.map((edit) => {
                const key = editKey(edit)
                const failure = failed.find((item) => editKey(item.edit) === key)
                return (
                  <li key={key} className="flex items-start gap-3 px-4 py-3">
                    <Checkbox
                      className="mt-1"
                      checked={!unchecked.has(key)}
                      onCheckedChange={(checked) => toggle(key, checked === true)}
                      aria-label={`Select the edit to ${edit.file} line ${edit.line}`}
                    />
                    <div className="min-w-0 text-sm">
                      <p className="font-mono break-all">
                        {edit.file}:{edit.line}
                      </p>
                      <p className="text-muted-foreground">
                        Replace the value of <span className="font-mono">{edit.key}</span> in{' '}
                        <span className="font-mono">{edit.block}</span> with <span className="font-mono">{`{{${edit.variable}}}`}</span>
                      </p>
                      {failure ? <p className="text-destructive-text">Cannot apply: {failure.reason}</p> : null}
                    </div>
                  </li>
                )
              })}
            </ul>
          )}
          {changed.length > 0 ? (
            <div className="space-y-2">
              <div className="flex flex-wrap gap-3">
                {changed.map((file) => (
                  <Button
                    key={file.path}
                    variant="outline"
                    size="sm"
                    title={file.path}
                    onClick={() => downloadTextFile(names.get(file.path) ?? file.path, file.text, 'text/plain')}
                  >
                    <Download className="mr-2 h-4 w-4" aria-hidden />
                    Download {names.get(file.path)}
                  </Button>
                ))}
              </div>
              <ul className="text-xs text-muted-foreground">
                {changed.map((file) => (
                  <li key={file.path}>
                    <span className="font-mono">{names.get(file.path)}</span> is <span className="font-mono">{file.path}</span>
                  </li>
                ))}
              </ul>
              {renamed ? (
                <p className="text-xs text-muted-foreground">
                  Files with the same name in different folders are downloaded with their folder in the name. Rename them back when you copy
                  them over the originals.
                </p>
              ) : null}
            </div>
          ) : null}
        </CardContent>
      </Card>

      <Card data-testid="bruno-manual">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            Manual steps
            <Badge variant="secondary" className="tabular-nums">
              {plan.manual.length}
            </Badge>
          </CardTitle>
          <CardDescription>These locations need a person. PostScope does not edit them.</CardDescription>
        </CardHeader>
        <CardContent>
          {plan.manual.length === 0 ? (
            <p className="text-sm text-muted-foreground">Nothing needs manual work.</p>
          ) : (
            <ul className="divide-y rounded-lg border">
              {plan.manual.map((item, index) => (
                <li key={`${item.findingId}:${item.file}:${item.line}:${index}`} className="px-4 py-3 text-sm">
                  <p className="font-mono break-all">
                    {item.file}:{item.line}
                  </p>
                  <p className="text-muted-foreground">{item.guidance}</p>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
