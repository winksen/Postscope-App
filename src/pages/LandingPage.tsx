import type { Icon } from '@phosphor-icons/react'
import { ArrowRight, BracketsCurly, ChartBar, Export, GitDiff, Key, LockOpen, ShieldCheck, Sparkle, Wrench } from '@phosphor-icons/react'
import { Link } from 'react-router-dom'
import { Button } from '@/components/ui/button'
import { HeroScan } from '@/components/marketing/hero-scan'
import { MarketingBackground, MarketingCtaButton, MarketingHeader } from '@/components/marketing/marketing-shell'

interface Item {
  title: string
  description: string
  icon: Icon
}

const CHECKS: Item[] = [
  {
    title: 'Secrets',
    description: 'Passwords, tokens and API keys written into headers, bodies, URLs, scripts or variables.',
    icon: Key,
  },
  {
    title: 'Authentication',
    description: 'Requests that change data with no sign of authentication, and literal Basic auth credentials.',
    icon: LockOpen,
  },
  {
    title: 'Variables and URLs',
    description: 'Hardcoded base URLs, plain HTTP endpoints and variables that are used but never defined.',
    icon: BracketsCurly,
  },
  {
    title: 'Hygiene',
    description: 'Duplicate names and missing descriptions, listed apart from security findings.',
    icon: Sparkle,
  },
]

const OUTCOMES: Item[] = [
  {
    title: 'A health score',
    description: 'A score out of 100 with a letter grade, broken down by category so you know where to start.',
    icon: ChartBar,
  },
  {
    title: 'Fixes you can apply',
    description: 'Replace hardcoded values with variables. Postman files are rewritten; Bruno files download one by one.',
    icon: Wrench,
  },
  {
    title: 'Comparisons',
    description: 'Compare two versions of a Postman collection, or check a collection against an OpenAPI 3.x description.',
    icon: GitDiff,
  },
  {
    title: 'Reports for your team',
    description: 'Export findings as HTML, Markdown or SARIF, and run the same checks in CI from the command line.',
    icon: Export,
  },
]

const STEPS = [
  {
    title: 'Open a collection',
    description: 'Drop a Postman JSON export or choose a Bruno collection folder. No account needed.',
  },
  {
    title: 'Read the findings',
    description: 'Each finding has a severity, the affected requests and what to change. Secret values are masked.',
  },
  {
    title: 'Fix and share',
    description: 'Apply repairs, check the new score and export a report.',
  },
] as const

const SECTION = 'mx-auto mt-24 max-w-4xl'

function SectionHeading({ id, title, lead }: { id: string; title: string; lead: string }) {
  return (
    <div className="mb-10 text-center">
      <h2 id={id} className="text-2xl font-semibold tracking-tight sm:text-3xl">
        {title}
      </h2>
      <p className="mx-auto mt-3 max-w-xl text-sm text-muted-foreground sm:text-base">{lead}</p>
    </div>
  )
}

function ItemGrid({ items }: { items: Item[] }) {
  return (
    <ul className="grid gap-4 sm:grid-cols-2">
      {items.map(({ title, description, icon: ItemIcon }) => (
        <li key={title} className="flex gap-4 rounded-xl border border-border bg-card p-5">
          <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-muted">
            <ItemIcon className="h-5 w-5 text-foreground" weight="fill" />
          </span>
          <div>
            <h3 className="text-base font-semibold tracking-tight">{title}</h3>
            <p className="mt-1 text-sm leading-relaxed text-muted-foreground">{description}</p>
          </div>
        </li>
      ))}
    </ul>
  )
}

export function LandingPage() {
  return (
    <div className="relative min-h-screen overflow-hidden bg-background">
      <MarketingBackground />

      <MarketingHeader actions={<MarketingCtaButton to="/analyze">Open analyzer</MarketingCtaButton>} />

      <main className="relative px-6 pb-16 pt-28">
        <section className="mx-auto flex max-w-4xl flex-col items-center text-center">
          <p className="mb-5 rounded-full border border-border bg-card px-4 py-1 text-xs font-medium text-foreground animate-fade-in">
            Security and quality checks for API collections
          </p>

          <h1 className="max-w-3xl text-4xl font-semibold tracking-tight text-foreground sm:text-5xl lg:text-6xl animate-fade-in">
            Understand your <span className="text-orange-700 dark:text-orange-400">Postman</span> collections in seconds
          </h1>

          <p className="mt-6 max-w-2xl text-base leading-relaxed text-muted-foreground sm:text-lg sm:leading-7 animate-fade-in">
            PostScope reads a Postman export or a Bruno collection folder and shows leaked secrets, missing authentication and untidy
            requests, with a score and the fixes. The analysis runs in your browser.
          </p>

          <div className="mt-10 flex flex-wrap items-center justify-center gap-3 animate-fade-in">
            <Button size="lg" className="gap-2 shadow-xs" asChild>
              <Link to="/analyze">
                Analyze a collection
                <ArrowRight className="h-4 w-4" />
              </Link>
            </Button>
            <Button size="lg" variant="secondary" asChild>
              <Link to="/samples">Try a sample collection</Link>
            </Button>
          </div>

          <div className="mt-14 flex w-full justify-center animate-fade-in">
            <HeroScan />
          </div>
        </section>

        <section className={SECTION} aria-labelledby="checks-heading">
          <SectionHeading
            id="checks-heading"
            title="What PostScope checks"
            lead="A shared collection often carries more than requests. These are the things worth finding before someone else does."
          />
          <ItemGrid items={CHECKS} />
        </section>

        <section className={SECTION} aria-labelledby="outcomes-heading">
          <SectionHeading id="outcomes-heading" title="What you get" lead="From one import, without setting anything up." />
          <ItemGrid items={OUTCOMES} />
        </section>

        <section className={SECTION} aria-labelledby="steps-heading">
          <SectionHeading id="steps-heading" title="How it works" lead="Three steps from an export to a safer collection." />
          <ol className="grid gap-4 md:grid-cols-3">
            {STEPS.map(({ title, description }, index) => (
              <li key={title} className="rounded-xl border border-border bg-card p-6">
                <span
                  aria-hidden="true"
                  className="flex h-8 w-8 items-center justify-center rounded-full bg-foreground text-sm font-semibold tabular-nums text-background"
                >
                  {index + 1}
                </span>
                <h3 className="mt-4 text-base font-semibold tracking-tight">{title}</h3>
                <p className="mt-2 text-sm leading-relaxed text-muted-foreground">{description}</p>
              </li>
            ))}
          </ol>
        </section>

        <section className={SECTION} aria-labelledby="privacy-heading">
          <div className="flex flex-col items-center gap-5 rounded-2xl border border-border bg-card p-8 text-center sm:p-10">
            <span className="flex h-14 w-14 items-center justify-center rounded-2xl bg-muted">
              <ShieldCheck className="h-7 w-7 text-foreground" weight="fill" />
            </span>
            <div>
              <h2 id="privacy-heading" className="text-2xl font-semibold tracking-tight">
                Your collection stays in your control
              </h2>
              <p className="mx-auto mt-3 max-w-xl text-sm leading-relaxed text-muted-foreground sm:text-base">
                Checks run in your browser. A Bruno folder is never uploaded. A team deployment can keep copies of Postman collections, and
                the import screen says so before you add one.
              </p>
            </div>
            <Button size="lg" className="gap-2 shadow-xs" asChild>
              <Link to="/analyze">
                Open the analyzer
                <ArrowRight className="h-4 w-4" />
              </Link>
            </Button>
          </div>
        </section>

        <footer className="mx-auto mt-16 max-w-4xl border-t border-border pt-8 text-center">
          <p className="text-xs text-muted-foreground">PostScope: security and quality checks for API collections.</p>
        </footer>
      </main>
    </div>
  )
}
