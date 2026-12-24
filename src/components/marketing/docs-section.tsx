import { ArrowSquareOut, Check, Copy, X } from '@phosphor-icons/react'
import { type ComponentType, type ReactNode, useEffect, useRef, useState } from 'react'
import { GITHUB_REPO_URL } from '@/components/marketing/marketing-shell'
import { BugArt, InstallArt, LicenseArt, SecurityArt } from '@/components/marketing/section-art'
import { Button } from '@/components/ui/button'
import { type DocBlock, parseDoc } from '@/lib/docMarkdown'
import { cn } from '@/lib/utils'

interface Doc {
  title: string
  description: string
  art: ComponentType
  /** Path in the repository. The panel shows this file, so the page and the repository cannot drift apart. */
  path: string
  load: () => Promise<{ default: string }>
  action?: { label: string; href: string }
}

const DOCS: Doc[] = [
  {
    title: 'Install',
    description: 'Run it from source, with Docker or from the command line.',
    art: InstallArt,
    path: 'docs/INSTALL.md',
    load: () => import('../../../docs/INSTALL.md?raw'),
  },
  {
    title: 'Report a bug',
    description: 'What to include, and how to keep secrets out.',
    art: BugArt,
    path: 'docs/REPORTING_BUGS.md',
    load: () => import('../../../docs/REPORTING_BUGS.md?raw'),
    action: { label: 'Open a bug report', href: `${GITHUB_REPO_URL}/issues/new?template=bug_report.yml` },
  },
  {
    title: 'Security',
    description: 'How to report a vulnerability privately.',
    art: SecurityArt,
    path: 'SECURITY.md',
    load: () => import('../../../SECURITY.md?raw'),
    action: { label: 'Report a vulnerability', href: `${GITHUB_REPO_URL}/security/advisories/new` },
  },
  {
    title: 'License',
    description: 'PostScope is open source under the MIT license.',
    art: LicenseArt,
    path: 'LICENSE',
    load: () => import('../../../LICENSE?raw'),
  },
]

const fileUrl = (path: string) => `${GITHUB_REPO_URL}/blob/main/${path}`

const LINK = 'font-medium text-foreground underline underline-offset-4'

/** Inline code, bold and links. A link to another document of this section opens it here. */
function Inline({ text, from, onOpen }: { text: string; from: string; onOpen: (path: string) => void }) {
  const parts = text.split(/(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\([^)]+\))/g)
  return (
    <>
      {parts.map((part, index) => {
        if (part.startsWith('`')) {
          return (
            <code key={index} className="rounded-sm bg-secondary px-1 py-0.5 text-[0.9em] text-foreground">
              {part.slice(1, -1)}
            </code>
          )
        }
        if (part.startsWith('**')) {
          return (
            <strong key={index} className="font-semibold text-foreground">
              {part.slice(2, -2)}
            </strong>
          )
        }
        const link = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(part)
        if (!link) return part
        const [, label, href] = link
        const url = new URL(href, fileUrl(from)).href
        const local = DOCS.find((doc) => fileUrl(doc.path) === url)
        return local ? (
          <button key={index} type="button" className={LINK} onClick={() => onOpen(local.path)}>
            {label}
          </button>
        ) : (
          <a key={index} href={url} target="_blank" rel="noreferrer" className={LINK}>
            {label}
          </a>
        )
      })}
    </>
  )
}

function CodeBlock({ code }: { code: string }) {
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    if (!copied) return
    const timer = window.setTimeout(() => setCopied(false), 1500)
    return () => window.clearTimeout(timer)
  }, [copied])

  return (
    <div className="flex items-start gap-2 rounded-lg bg-background p-3">
      <pre className="min-w-0 flex-1 whitespace-pre-wrap py-1 text-xs wrap-anywhere leading-relaxed text-foreground">{code}</pre>
      {/* The clipboard only exists on https and localhost. */}
      {window.isSecureContext && (
        <Button
          variant="ghost"
          size="icon"
          className="h-7 w-7 shrink-0"
          aria-label={copied ? 'Copied' : 'Copy commands'}
          onClick={() => void navigator.clipboard.writeText(code).then(() => setCopied(true))}
        >
          {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
        </Button>
      )}
    </div>
  )
}

function Blocks({ blocks, from, onOpen }: { blocks: DocBlock[]; from: string; onOpen: (path: string) => void }) {
  const inline = (text: string): ReactNode => <Inline text={text} from={from} onOpen={onOpen} />
  return (
    <div className="space-y-3 text-sm leading-relaxed text-muted-foreground">
      {blocks.map((block, index) => {
        if (block.type === 'code') return <CodeBlock key={index} code={block.text} />
        if (block.type === 'paragraph') return <p key={index}>{inline(block.text)}</p>
        const List = block.ordered ? 'ol' : 'ul'
        return (
          <List key={index} className={cn('space-y-1.5 pl-5', block.ordered ? 'list-decimal' : 'list-disc')}>
            {block.items.map((item) => (
              <li key={item}>{inline(item)}</li>
            ))}
          </List>
        )
      })}
    </div>
  )
}

function DocPanel({ doc, onOpen, onClose }: { doc: Doc; onOpen: (path: string) => void; onClose: () => void }) {
  const [source, setSource] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)
  const panel = useRef<HTMLDivElement>(null)

  useEffect(() => {
    let current = true
    doc.load().then(
      (module) => current && setSource(module.default),
      () => current && setFailed(true)
    )
    return () => {
      current = false
    }
  }, [doc])

  useEffect(() => {
    if (source !== null) panel.current?.scrollIntoView({ block: 'nearest' })
  }, [source])

  const parsed = source === null ? null : parseDoc(source)

  return (
    <div
      ref={panel}
      id="doc-panel"
      role="region"
      aria-label={doc.title}
      className="mt-4 scroll-mt-20 rounded-2xl bg-card p-3 shadow-xs animate-fade-in"
    >
      <div className="flex flex-wrap items-center gap-2 px-3 py-2">
        <h3 className="mr-auto text-xl font-semibold tracking-tight">{parsed?.title ?? doc.title}</h3>
        {doc.action && (
          <Button size="sm" asChild>
            <a href={doc.action.href} target="_blank" rel="noreferrer">
              {doc.action.label}
            </a>
          </Button>
        )}
        <Button size="sm" variant="secondary" className="gap-1.5" asChild>
          <a href={fileUrl(doc.path)} target="_blank" rel="noreferrer">
            View on GitHub
            <ArrowSquareOut className="h-4 w-4" />
          </a>
        </Button>
        <Button size="icon" variant="ghost" className="h-8 w-8" aria-label="Close" onClick={onClose}>
          <X className="h-4 w-4" />
        </Button>
      </div>

      {!parsed && (
        <p role="status" className="px-3 py-4 text-sm text-muted-foreground">
          {failed ? 'This document could not be loaded. Open it on GitHub instead.' : 'Loading'}
        </p>
      )}

      {parsed && (
        <>
          {parsed.intro.length > 0 && (
            <div className="px-3 pb-3 pt-1">
              <Blocks blocks={parsed.intro} from={doc.path} onOpen={onOpen} />
            </div>
          )}
          <div className="grid gap-3 md:grid-cols-2">
            {parsed.sections.map((section) => (
              <section key={section.title} className="min-w-0 rounded-xl bg-muted p-4 md:last:odd:col-span-2">
                <h4 className="mb-2 text-sm font-semibold tracking-tight">{section.title}</h4>
                <Blocks blocks={section.blocks} from={doc.path} onOpen={onOpen} />
              </section>
            ))}
          </div>
        </>
      )}
    </div>
  )
}

/** The documentation cards, with the chosen document shown under them. */
export function DocsSection() {
  const [openPath, setOpenPath] = useState<string | null>(null)
  const open = DOCS.find((doc) => doc.path === openPath)

  return (
    <>
      <ul className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {DOCS.map(({ title, description, art: DocArt, path }) => (
          <li key={path}>
            <button
              type="button"
              aria-expanded={path === openPath}
              aria-controls={path === openPath ? 'doc-panel' : undefined}
              onClick={() => setOpenPath(path === openPath ? null : path)}
              className={cn(
                'flex h-full w-full flex-col rounded-2xl bg-card p-3 text-left shadow-xs transition-shadow hover:shadow-md',
                'focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring',
                path === openPath && 'ring-2 ring-foreground'
              )}
            >
              <span className="block rounded-xl bg-muted p-2">
                <DocArt />
              </span>
              <span className="block px-2 pb-2 pt-4">
                <span className="block text-base font-semibold tracking-tight">{title}</span>
                <span className="mt-1 block text-sm leading-relaxed text-muted-foreground">{description}</span>
              </span>
            </button>
          </li>
        ))}
      </ul>
      {open && <DocPanel key={open.path} doc={open} onOpen={setOpenPath} onClose={() => setOpenPath(null)} />}
    </>
  )
}
