/**
 * PostScope CLI: audit Postman collections in CI with the same engine as the web app.
 *
 *   npm run scan -- collection.json --format sarif --output postscope.sarif --fail-on critical
 *
 * Exit codes: 0 = passed, 1 = policy failed (findings at/above --fail-on or score below --min-score),
 * 2 = usage or input error.
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseCollection } from '../src/lib/parser'
import { runAuditDetailed, sanitizeAuditOptions, type AuditOptions, type Finding } from '../src/lib/auditor'
import { calculateScore } from '../src/lib/scorer'
import {
  buildJsonReport,
  buildMarkdownReport,
  buildReport,
  buildSarifReport,
  type ReportContext,
  type ReportFormat,
} from '../src/lib/reportExport'
import { renderHtmlReports } from '../src/lib/htmlReport'
import { buildJunitReport } from '../src/lib/junitReport'
import { resolveWithOverlays, explanationLines } from '../src/lib/policyOverlay'
import { diagnose, diagnosticLine, type Diagnostic } from './diagnostics'
import { batchCommand } from './batch'
import { runInit } from './init'
import { loadOverlays } from './policyOverlays'
import { loadTeamRules, type TeamRuleResult } from './teamRules'
import { expandInputs, findSiblingEnvironments } from './inputs'
import { ChangeScopeError, gitChanges, planScope, scopeLines, type Candidate, type ScopePlan } from './changeScope'
import { attachEvidencePointers } from '../src/lib/evidencePointers'
import { redactCollection, redactEnvironment } from '../src/lib/redaction'
import {
  CONFIG_FILE_NAME,
  parseDeploymentPolicy,
  parseProjectConfig,
  type DeploymentPolicy,
  type ProjectConfig,
} from '../src/lib/projectConfig'
import { selectEnvironment, parseManifestFile, type ManifestFile } from '../src/lib/inputManifest'
import { runEnvironmentMatrix, matrixLines } from '../src/lib/environmentMatrix'
import { sha256Hex } from '../src/lib/sha256'
import { compactContract, currentRuleContract } from '../src/lib/ruleGovernance'
import { buildProvenance, gateRefusal, provenanceSummary } from '../src/lib/provenance'
import { checkInputBytes, checkInputText } from '../src/lib/inputLimits'
import { formatDoctorReport, inspectDeployment } from '../server/doctor'
import { applyReportProfile, isReportProfile, REPORT_PROFILES, type ReportProfile } from '../src/lib/reportPrivacy'
import { buildCoverage, coverageLines } from '../src/lib/coverage'
import { analysisLimits } from '../src/lib/analysisLimits'
import { baselineReviewLines, compareBaselines } from '../src/lib/baselineReview'
import { applyBaseline, baselineDelta, buildBaseline, checkBaseline, parseBaseline, type Baseline } from '../src/lib/baseline'
import { attachEnvironments, detectEnvironmentKind, parseEnvironment, type EnvironmentKind } from '../src/lib/environment'
import { RULE_LIST } from '../src/lib/rules'
import { RepairPlanError, applyRepairPlanFile, createRepairPlanFile, parseRepairPlanFile } from '../src/lib/repairPlanFile'
import { RepairConflictError } from '../src/lib/repairConflicts'
import {
  COMPLIANCE_FRAMEWORKS,
  FRAMEWORK_LABELS,
  groupByControl,
  isComplianceFramework,
  type ComplianceFramework,
} from '../src/lib/compliance'
import { parseRulePacks, type RulePackSettings } from '../src/lib/rulePacks'
import { compareCollections, newFindingsAtOrAbove } from '../src/lib/compare'
import { buildComparisonJson, buildComparisonMarkdown, buildComparisonText } from '../src/lib/compareReport'
import { readPackageVersion } from '../server/appVersion'
import { MAX_ARTIFACT_BYTES, summarizeReport } from '../src/lib/prSummary'
import { createHash } from 'node:crypto'
import { assessSource, DEFAULT_MAX_AGE_HOURS, parseSourceRecord, reconcileFetch, type SourceRecord } from '../src/lib/sourceProvenance'
import { DEFAULT_KEY_ENV, FETCH_EXIT_CODES, fetchPostmanCollection, readKeyFile, scrub } from './postmanFetch'
import { isSeverity, parseScoreWeights, severityRank, type ScoreWeights, type Severity } from '../src/lib/severity'

type Format = 'text' | 'json' | 'sarif' | 'markdown' | 'html' | 'junit' | 'identity-csv'
type FailOn = Severity | 'none'

interface CliOptions {
  inputs: string[]
  format: Format
  /** `--format` was given. Without it, `--report` alone keeps stdout free of a report. */
  formatGiven: boolean
  output?: string
  /** Extra reports written from the same analysis (`--report <format>=<file>`, repeatable). */
  reports: Array<{ format: Format; file: string }>
  /** Scan only collections that changed since this Git revision (`--changed-since`). */
  changedSince?: string
  include: string[]
  exclude: string[]
  /** Where to write the scan scope (`--scope-report`): what was scanned or skipped and why, with file hashes. */
  scopeReport?: string
  failOn: FailOn
  minScore?: number
  audit: AuditOptions
  weights?: ScoreWeights
  /** Project config file (`.postscope.json`); discovered upward from each input when omitted. */
  config?: string
  noConfig: boolean
  /** Deployment policy file: defaults and minimums an administrator sets for everyone (also `POSTSCOPE_DEPLOYMENT_POLICY`). */
  deploymentPolicy?: string
  /** Fail unless the result is governed (deployment minimums, no local change) and made by a trusted CI run. */
  requireGoverned: boolean
  /** Fail when parser warnings, unsupported protocols, dynamic scripts or unresolved hosts limited the analysis (`--require-complete-analysis`). */
  requireCompleteAnalysis: boolean
  baseline?: string
  writeBaseline?: string
  /** Replace a baseline after a policy change, printing what it adds and removes. */
  rebaseBaseline?: string
  sanitize?: string
  /** Group reports by the controls of this framework (`--compliance`). */
  compliance?: ComplianceFramework
  /** Also remove personal data from the sanitized copy (`--redact-pii`). */
  redactPii: boolean
  /** Sharing profile (`--profile`); `external` replaces names, hosts, paths and credentials in every report format. */
  profile?: ReportProfile
  /** Extra identifiers that must not appear in an external report (`--internal-identifier`, repeatable). */
  internalIdentifiers: string[]
  /** Postman environment and globals export files (applied to every collection). */
  environments: Array<{ file: string; globals: boolean }>
  /** Also analyze the environment and globals files stored next to each collection. */
  autoEnv: boolean
  /** Input manifest (`--manifest`): ordered files, optional sha256 pins and the environment to apply. */
  manifest?: string
  /** Environment to apply, by name (`--use-environment`). An unknown name applies none and is disclosed. */
  useEnvironment?: string
  /** Explicit clock for expiring suppressions (`--now`, or `POSTSCOPE_NOW`). UTC; the machine's time zone is never used. */
  now?: Date
  /** Audit against several environments (`--matrix all` or `--matrix a,b`), each with its own outcome. */
  matrix?: 'all' | string[]
  quiet: boolean
}

const HELP = `PostScope CLI: audit Postman collections for secrets, auth gaps, and hygiene.

Usage: postscope [scan] [options] <collection.json | folder | glob ...>   (use "-" to read stdin)
       postscope doctor [--json] [--strict]   (check the deployment settings of the server, see "postscope doctor --help")
       postscope diff <old.json> <new.json> [options]   (compare two versions, see "postscope diff --help")
       npm run scan -- [options] <...>

Folders are searched for *.postman_collection.json. Quote globs so the tool expands them on every shell:
  postscope scan "collections/**/*.postman_collection.json" --fail-on warning

Options:
  -f, --format <text|json|sarif|markdown|html|junit|identity-csv>
                                           Report format (default: text). html is one self-contained file without scripts;
                                           junit is for the tests tab of GitLab, Azure DevOps and Jenkins
  -o, --output <file>                      Write the report to a file instead of stdout
      --changed-since <rev>                Scan only collections that changed since this Git revision (committed, staged, unstaged or new). A
                                           changed project config, environment, baseline, manifest or deployment policy scans again every
                                           collection it affects. Deleted collections are listed, not scanned. Git is run read only,
                                           without hooks. Nothing to scan exits 0 and says so
      --include <glob>                     With --changed-since: only consider collections matching this glob (repeatable, relative to the
                                           repository root)
      --exclude <glob>                     With --changed-since: leave out collections matching this glob (repeatable)
      --scope-report <file>                With --changed-since: write what was scanned, skipped or deleted and why, with file hashes
      --report <format>=<file>             Also write this format to a file from the same analysis (repeatable), for example
                                           --report sarif=postscope.sarif --report markdown=summary.md --report junit=junit.xml.
                                           The scan runs once, so every file describes the same input and policy digest. Without
                                           --format, nothing else is printed to stdout
      --fail-on <critical|warning|info|none>
                                           Exit 1 when a finding at or above this severity exists (default: critical)
      --min-score <0-100>                  Exit 1 when any collection scores below this value
      --disable <RULE,RULE>                Disable rules (see --list-rules)
      --severity <RULE=level,...>          Override rule severities (critical, warning, info)
      --packs <auto|none|PACK,-PACK,...>   Rule packs: auto (default) turns the identity packs on when the collection shows identity
                                           signals; list packs to force them on, prefix with - to force them off, none switches them
                                           all off (packs: iam-am, iam-iga, iam-pam, iam-platform, quality; quality never runs under auto)
      --config <file>                      Project config (default: the nearest .postscope.json above the input file)
      --no-config                          Ignore any .postscope.json
      --deployment-policy <file>           Deployment policy (defaults and minimums that a project or flag cannot weaken); or POSTSCOPE_DEPLOYMENT_POLICY
      --require-complete-analysis          Fail (with a distinct reason) when the analysis was partial: parser warnings, unsupported protocols, dynamic scripts or unresolved hosts
      --require-governed                   Fail unless the result follows the deployment minimums with no local change and runs in CI (CI=true)
      --baseline <file>                    Report and fail only on findings that are not in this baseline file
      --write-baseline <file>              Write the current findings as a baseline (bound to the collection and policy) and exit 0
      --rebase-baseline <file>             Replace a baseline after a policy change; prints the occurrences it adds and removes, exits 0
      --weights <critical=N,warning=N,info=N>
                                           Points deducted per finding severity (default critical=20,warning=8,info=2)
      --sanitize <file>                    Write a copy with credentials replaced by {{variables}} (single input).
                                           Environment files are written next to it as <name>.sanitized.postman_environment.json
      --compliance <nist-800-53|iso-27001|cis-v8>
                                           Group the markdown, html and json reports by the controls of a framework
      --profile <internal|external>        Sharing profile. external replaces collection, folder, request and environment names, hosts,
                                           URL paths, client ids and credentials in every report format (default: internal)
      --internal-identifier <text>         A string that must not appear in an external report (repeatable; also in .postscope.json under
                                           privacy.internalIdentifiers)
      --redact-pii                         With --sanitize, also replace personal data (emails, phone and card numbers, IBANs, national ids,
                                           dates of birth, employee ids) in request bodies and saved examples
      --auto-env                           Also use the *.postman_environment.json and *.postman_globals.json next to each collection
  -e, --environment <file>                 Postman environment export to analyze with the collections (repeatable)
      --globals <file>                     Postman globals export to analyze with the collections (repeatable)
      --manifest <file>                    JSON file listing the collection, environments and globals in order (optional sha256 pins) and
                                           the environment to apply; a missing file or a hash mismatch exits 2
      --use-environment <name>             Apply the environment with this name; an unknown name applies none and is stated in the report
      --matrix <all|a,b>                   Audit against every environment, or the named ones (at most 8), with a separate outcome for each;
                                           the run fails when any of them fails
      --now <date|datetime>                Clock for expiring suppressions, in UTC (also POSTSCOPE_NOW); default is the current time
      --list-rules                         Print every rule id and exit
  -q, --quiet                              Only print the report (no summary on stderr)
  -v, --version                            Print the version
  -h, --help                               Show this help
`

const REPORT_FORMATS = ['text', 'json', 'sarif', 'markdown', 'html', 'junit', 'identity-csv']

class UsageError extends Error {}

function readVersion(): string {
  return readPackageVersion() ?? process.env.APP_VERSION ?? 'unknown'
}

function parseArgs(rawArgv: string[]): CliOptions | 'help' | 'version' | 'rules' {
  // `postscope scan <paths>` is the documented form; the bare form keeps working for existing scripts.
  const argv = rawArgv[0] === 'scan' ? rawArgv.slice(1) : rawArgv
  const options: CliOptions = {
    inputs: [],
    format: 'text',
    formatGiven: false,
    reports: [],
    include: [],
    exclude: [],
    failOn: 'critical',
    audit: {},
    environments: [],
    autoEnv: false,
    noConfig: false,
    requireGoverned: false,
    requireCompleteAnalysis: false,
    quiet: false,
    redactPii: false,
    internalIdentifiers: [],
  }
  const disabled: string[] = []
  const overrides: Record<string, string> = {}
  let rulePacks: RulePackSettings | undefined

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    const value = () => {
      const next = argv[++i]
      if (next === undefined) throw new UsageError(`Missing value for ${arg}`)
      return next
    }
    switch (arg) {
      case '-h':
      case '--help':
        return 'help'
      case '-v':
      case '--version':
        return 'version'
      case '--list-rules':
        return 'rules'
      case '-f':
      case '--format': {
        const format = value()
        if (!['text', 'json', 'sarif', 'markdown', 'html', 'junit', 'identity-csv'].includes(format))
          throw new UsageError(`Unknown format "${format}"`)
        options.format = format as Format
        options.formatGiven = true
        break
      }
      case '--changed-since':
        options.changedSince = value()
        break
      case '--include': {
        const glob = value()
        if (glob.length > 200) throw new UsageError('--include is too long')
        options.include.push(glob)
        break
      }
      case '--exclude': {
        const glob = value()
        if (glob.length > 200) throw new UsageError('--exclude is too long')
        options.exclude.push(glob)
        break
      }
      case '--scope-report':
        options.scopeReport = value()
        break
      case '--report': {
        const spec = value()
        const at = spec.indexOf('=')
        const format = at === -1 ? '' : spec.slice(0, at)
        const file = at === -1 ? '' : spec.slice(at + 1)
        if (!REPORT_FORMATS.includes(format) || !file)
          throw new UsageError(`--report needs <format>=<file> with a format of ${REPORT_FORMATS.join(', ')}`)
        options.reports.push({ format: format as Format, file })
        break
      }
      case '-o':
      case '--output':
        options.output = value()
        break
      case '--fail-on': {
        const level = value()
        if (level !== 'none' && !isSeverity(level)) throw new UsageError(`Unknown --fail-on level "${level}"`)
        options.failOn = level as FailOn
        break
      }
      case '--min-score': {
        const score = Number(value())
        if (!Number.isFinite(score) || score < 0 || score > 100) throw new UsageError('--min-score must be between 0 and 100')
        options.minScore = score
        break
      }
      case '--disable':
        disabled.push(
          ...value()
            .split(',')
            .map((rule) => rule.trim().toUpperCase())
            .filter(Boolean)
        )
        break
      case '--severity':
        for (const pair of value().split(',')) {
          const [rule, level] = pair.split('=').map((part) => part.trim())
          if (!rule || !level || !isSeverity(level)) throw new UsageError(`Invalid --severity entry "${pair}"`)
          overrides[rule.toUpperCase()] = level
        }
        break
      case '--packs': {
        const parsed = parseRulePacks(value())
        if (parsed.errors.length) throw new UsageError(`Invalid --packs: ${parsed.errors.join('; ')}`)
        rulePacks = parsed.settings
        break
      }
      case '--config':
        options.config = value()
        break
      case '--no-config':
        options.noConfig = true
        break
      case '--deployment-policy':
        options.deploymentPolicy = value()
        break
      case '--require-governed':
        options.requireGoverned = true
        break
      case '--require-complete-analysis':
        options.requireCompleteAnalysis = true
        break
      case '--baseline':
        options.baseline = value()
        break
      case '--rebase-baseline':
        options.rebaseBaseline = value()
        break
      case '--write-baseline':
        options.writeBaseline = value()
        break
      case '--weights': {
        const parsed = parseScoreWeights(value())
        if (parsed.errors.length) throw new UsageError(`Invalid --weights: ${parsed.errors.join('; ')}`)
        options.weights = parsed.weights
        break
      }
      case '--sanitize':
        options.sanitize = value()
        break
      case '--compliance': {
        const framework = value()
        if (!isComplianceFramework(framework))
          throw new UsageError(`Unknown --compliance framework "${framework}" (use ${COMPLIANCE_FRAMEWORKS.join(', ')})`)
        options.compliance = framework
        break
      }
      case '--profile': {
        const profile = value()
        if (!isReportProfile(profile)) throw new UsageError(`Unknown --profile "${profile}" (use ${REPORT_PROFILES.join(', ')})`)
        options.profile = profile
        break
      }
      case '--internal-identifier': {
        const identifier = value().trim()
        if (identifier.length < 3) throw new UsageError('--internal-identifier needs at least 3 characters')
        options.internalIdentifiers.push(identifier)
        break
      }
      case '--redact-pii':
        options.redactPii = true
        break
      case '-e':
      case '--environment':
        options.environments.push({ file: value(), globals: false })
        break
      case '--globals':
        options.environments.push({ file: value(), globals: true })
        break
      case '--auto-env':
        options.autoEnv = true
        break
      case '--matrix': {
        const raw = value()
        options.matrix =
          raw === 'all'
            ? 'all'
            : raw
                .split(',')
                .map((item) => item.trim())
                .filter(Boolean)
        break
      }
      case '--now': {
        const raw = value()
        const when = new Date(/^\d{4}-\d{2}-\d{2}$/.test(raw) ? `${raw}T00:00:00Z` : raw)
        if (Number.isNaN(when.getTime())) throw new UsageError(`--now: ${raw} is not a date.`)
        options.now = when
        break
      }
      case '--manifest':
        options.manifest = value()
        break
      case '--use-environment':
        options.useEnvironment = value()
        break
      case '-q':
      case '--quiet':
        options.quiet = true
        break
      default:
        if (arg.startsWith('-') && arg !== '-') throw new UsageError(`Unknown option "${arg}"`)
        options.inputs.push(arg)
    }
  }

  const known = new Set<string>(RULE_LIST.map((rule) => rule.id))
  const unknownRules = [...disabled, ...Object.keys(overrides)].filter((rule) => !known.has(rule))
  if (unknownRules.length) throw new UsageError(`Unknown rule id(s): ${unknownRules.join(', ')}`)
  options.audit = sanitizeAuditOptions({ disabledRules: disabled, severityOverrides: overrides, rulePacks })

  if (!options.now && process.env.POSTSCOPE_NOW) {
    const when = new Date(
      /^\d{4}-\d{2}-\d{2}$/.test(process.env.POSTSCOPE_NOW) ? `${process.env.POSTSCOPE_NOW}T00:00:00Z` : process.env.POSTSCOPE_NOW
    )
    if (Number.isNaN(when.getTime())) throw new UsageError('POSTSCOPE_NOW is not a date.')
    options.now = when
  }
  if (options.manifest) applyManifest(options)
  if (!options.inputs.length) throw new UsageError('Provide at least one collection file.')
  if (options.redactPii && !options.sanitize) throw new UsageError('--redact-pii needs --sanitize <file>.')
  if (options.rebaseBaseline && (options.baseline || options.writeBaseline)) throw new UsageError('Use --rebase-baseline on its own.')
  if (options.baseline && options.writeBaseline) throw new UsageError('Use either --baseline or --write-baseline, not both.')
  if (options.config && options.noConfig) throw new UsageError('Use either --config or --no-config, not both.')
  if ((options.include.length || options.exclude.length || options.scopeReport) && !options.changedSince)
    throw new UsageError('--include, --exclude and --scope-report belong to --changed-since.')
  const targets = [...options.reports.map((report) => path.resolve(report.file)), ...(options.output ? [path.resolve(options.output)] : [])]
  if (new Set(targets).size !== targets.length) throw new UsageError('Two reports would be written to the same file.')
  if (options.reports.length && (options.writeBaseline || options.rebaseBaseline))
    throw new UsageError('--report cannot be combined with --write-baseline or --rebase-baseline.')
  return options
}

/** Reads a collection after the shared size check, so an oversized file is refused before it is read. */
function readInput(input: string): string {
  if (input !== '-') {
    const refusal = checkInputBytes(fs.statSync(input).size, 'collection', input)
    if (refusal) throw new UsageError(refusal.message)
  }
  const text = input === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(input, 'utf8')
  const refusal = checkInputText(text, 'collection', input === '-' ? 'from stdin' : input)
  if (refusal) throw new UsageError(refusal.message)
  return text
}

interface AnalyzedFile {
  input: string
  ctx: ReportContext
  /** Project config file that applied to this input, if any. */
  configFile?: string
  /** Active findings before the baseline was applied (what `--write-baseline` records). */
  beforeBaseline: Finding[]
  /** Results of the project's own rules and pinned packs. */
  team?: TeamRuleResult
}

/** Finds the nearest `.postscope.json` at or above the input's folder (the working folder for stdin). */
function discoverConfig(input: string): string | undefined {
  let dir = input === '-' ? process.cwd() : path.dirname(path.resolve(input))
  for (;;) {
    const candidate = path.join(dir, CONFIG_FILE_NAME)
    if (fs.existsSync(candidate)) return candidate
    const parent = path.dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
}

function loadProjectConfig(file: string): ProjectConfig {
  let json: unknown
  try {
    json = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (error) {
    throw new UsageError(`${file}: cannot read project config (${error instanceof Error ? error.message : String(error)})`)
  }
  const { config, errors } = parseProjectConfig(json)
  if (errors.length) throw new UsageError(`${file}: invalid project config\n  - ${errors.join('\n  - ')}`)
  return config
}

const isCi = (): boolean => /^(1|true|yes)$/i.test(process.env.CI ?? '')

function loadDeploymentPolicy(file: string | undefined): DeploymentPolicy | undefined {
  const path_ = file ?? process.env.POSTSCOPE_DEPLOYMENT_POLICY
  if (!path_) return undefined
  let json: unknown
  try {
    json = JSON.parse(fs.readFileSync(path_, 'utf8'))
  } catch (error) {
    throw new UsageError(`${path_}: cannot read deployment policy (${error instanceof Error ? error.message : String(error)})`)
  }
  const { policy, errors } = parseDeploymentPolicy(json)
  if (errors.length) throw new UsageError(`${path_}: invalid deployment policy\n  - ${errors.join('\n  - ')}`)
  return policy
}

/**
 * The deployment policy, the project config and the command line flags, resolved by the one policy model the browser
 * uses too (`src/lib/policy.ts`): flags add to the project, and nothing weakens the deployment minimums.
 */
function effectivePolicy(
  options: { audit: AuditOptions; weights?: ScoreWeights; deploymentPolicy?: string },
  config: ProjectConfig | undefined,
  configFile?: string
) {
  const deployment = loadDeploymentPolicy(options.deploymentPolicy)
  let overlays
  try {
    overlays = loadOverlays(config, configFile)
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error))
  }
  const resolution = resolveWithOverlays(
    {
      deployment: deployment?.defaults,
      project: config,
      local: { ...options.audit, weights: options.weights },
      minimums: deployment?.minimums,
    },
    overlays
  )
  for (const note of resolution.overruled) process.stderr.write(`Policy: ${note}\n`)
  return { ...resolution.policy, mode: resolution.mode, explanation: resolution.explanation }
}

function loadBaseline(file: string): Baseline {
  try {
    return parseBaseline(JSON.parse(fs.readFileSync(file, 'utf8')))
  } catch (error) {
    throw new UsageError(`${file}: cannot read baseline (${error instanceof Error ? error.message : String(error)})`)
  }
}

/** Pinned hashes from the manifest, by resolved path. */
const manifestPins = new Map<string, string>()

function applyManifest(options: CliOptions): void {
  let manifest: ManifestFile
  const base = path.dirname(path.resolve(options.manifest as string))
  try {
    manifest = parseManifestFile(fs.readFileSync(options.manifest as string, 'utf8'))
  } catch (error) {
    throw new UsageError(`${options.manifest}: ${error instanceof Error ? error.message : String(error)}`)
  }
  const resolve = (entry: { file: string; sha256?: string }): string => {
    const file = path.resolve(base, entry.file)
    if (!fs.existsSync(file)) throw new UsageError(`${options.manifest}: ${entry.file} does not exist`)
    if (entry.sha256) manifestPins.set(file, entry.sha256)
    return file
  }
  if (manifest.collection && !options.inputs.length) options.inputs.push(resolve(manifest.collection))
  for (const entry of manifest.environments) options.environments.push({ file: resolve(entry), globals: entry.globals })
  if (manifest.activeEnvironment && options.useEnvironment === undefined) options.useEnvironment = manifest.activeEnvironment
}

function verifyPin(file: string, text: string): void {
  const pinned = manifestPins.get(path.resolve(file))
  if (pinned && sha256Hex(text) !== pinned)
    throw new UsageError(`${file}: sha256 does not match the manifest (expected ${pinned.slice(0, 12)}...)`)
}

interface LoadedEnvironment {
  file: string
  text: string
  json: unknown
  kind: EnvironmentKind
  name: string
}

function loadEnvironments(entries: CliOptions['environments']): LoadedEnvironment[] {
  return entries.map(({ file, globals }) => {
    let text: string
    let json: unknown
    try {
      const refusal = checkInputBytes(fs.statSync(file).size, 'environment', file)
      if (refusal) throw new UsageError(refusal.message)
      text = fs.readFileSync(file, 'utf8')
      verifyPin(file, text)
      const depth = checkInputText(text, 'environment', file)
      if (depth) throw new UsageError(depth.message)
      json = JSON.parse(text)
    } catch (error) {
      if (error instanceof UsageError) throw error
      throw new UsageError(`${file}: cannot read environment file (${error instanceof Error ? error.message : String(error)})`)
    }
    const kind = detectEnvironmentKind(json, file)
    if (!kind) throw new UsageError(`${file}: not a Postman environment or globals export (missing values array)`)
    if (globals && kind !== 'globals')
      throw new UsageError(`${file}: --globals expects a globals export; use --environment for environment files`)
    return { file, text, json, kind, name: parseEnvironment(json, file).name }
  })
}

/** `dev.postman_environment.json` becomes `dev`. */
function environmentStem(file: string): string {
  return path
    .basename(file)
    .replace(/\.postman_(?:environment|globals)\.json$/i, '')
    .replace(/\.json$/i, '')
}

function analyzeFile(
  input: string,
  options: CliOptions,
  appVersion: string,
  environments: LoadedEnvironment[],
  baseline?: Baseline
): { result: AnalyzedFile; json: unknown } {
  let json: unknown
  let sourceText = ''
  try {
    sourceText = readInput(input)
    if (input !== '-') verifyPin(input, sourceText)
    json = JSON.parse(sourceText)
  } catch (error) {
    if (error instanceof UsageError) throw error
    throw new UsageError(`${input}: not valid JSON (${error instanceof Error ? error.message : String(error)})`)
  }
  // Accept PostScope library records ({ rawJson }) as well as plain exports.
  if (json && typeof json === 'object' && typeof (json as { rawJson?: unknown }).rawJson === 'string') {
    sourceText = (json as { rawJson: string }).rawJson
    json = JSON.parse(sourceText)
  }
  let parsed
  try {
    parsed = attachEnvironments(
      parseCollection(json),
      environments.map((environment) => environment.text)
    )
    if (options.useEnvironment !== undefined) parsed = selectEnvironment(parsed, options.useEnvironment).parsed
  } catch {
    throw new UsageError(`${input}: not a Postman collection (missing item array)`)
  }
  const configFile = options.noConfig ? undefined : (options.config ?? discoverConfig(input))
  const config = configFile ? loadProjectConfig(configFile) : undefined
  const policy = effectivePolicy(options, config, configFile)
  let team: TeamRuleResult | undefined
  try {
    team = loadTeamRules(config, configFile, appVersion)?.(parsed)
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error))
  }
  const { findings: allActive, suppressed, packs } = runAuditDetailed(parsed, { ...policy.audit, now: options.now })
  const provenance = buildProvenance({
    appVersion,
    parsed,
    audit: policy.audit,
    weights: policy.weights,
    packs,
    sourceText,
    policyMode: policy.mode,
    origin: isCi() ? 'ci' : 'cli',
    environmentTexts: environments.map((environment) => environment.text),
    environmentLabels: environments.map((environment) => environment.name),
    requestedEnvironment: options.useEnvironment,
    activeFindings: allActive.length,
    suppressedCount: suppressed.reduce((total, finding) => total + finding.suppressions.length, 0),
  })
  let baselineBinding: 'bound' | 'unbound' | undefined
  if (baseline) {
    const check = checkBaseline(
      baseline,
      {
        source: parsed.name,
        policy: provenance.policy.digest,
        ruleset: provenance.engine.ruleset.digest,
        contract: compactContract(currentRuleContract(), (text) => sha256Hex(text).slice(0, 8)),
      },
      options.rebaseBaseline !== undefined
    )
    if (check.refusal) throw new UsageError(`${input}: baseline refused: ${check.refusal}`)
    if (check.warning) process.stderr.write(`Warning: ${check.warning}\n`)
    baselineBinding = check.binding
  }
  const applied = baseline ? applyBaseline(allActive, baseline) : undefined
  const findings = applied ? applied.findings : allActive
  if (provenance.coverage)
    provenance.coverage = buildCoverage({
      requests: parsed.requests.length,
      audit: policy.audit,
      packs,
      active: findings.length,
      suppressed: suppressed.reduce((total, finding) => total + finding.suppressions.length, 0),
      baselined: applied?.hidden,
      unresolved: provenance.manifest?.unresolved,
      limits: analysisLimits(parsed),
    })
  const score = calculateScore(parsed, findings, policy.weights)
  const located = attachEvidencePointers(json, parsed, findings)
  return {
    result: {
      input,
      configFile,
      team,
      beforeBaseline: allActive,
      ctx: {
        parsed,
        findings: located,
        score,
        appVersion,
        sourceName: input === '-' ? undefined : path.basename(input),
        suppressed: attachEvidencePointers(json, parsed, suppressed),
        baselined: applied?.hidden,
        baselineBinding,
        sourceText,
        compliance: options.compliance,
        provenance,
        matrix: options.matrix ? runEnvironmentMatrix(parsed, options.matrix, policy.audit, policy.weights, options.failOn) : undefined,
        privacy: {
          profile: options.profile ?? config?.privacy?.profile ?? 'internal',
          internalIdentifiers: [...(config?.privacy?.internalIdentifiers ?? []), ...options.internalIdentifiers],
        },
      },
    },
    json,
  }
}

/**
 * Narrows the collections to scan to the ones affected by what changed since a Git revision, and writes the scope report.
 * Shared inputs (explicit environments, baseline, manifest, deployment policy and an explicit config) rescan everything.
 */
function applyChangedScope(
  inputs: string[],
  options: CliOptions,
  explicit: Array<{ file: string; globals: boolean }>
): { inputs: string[]; plan: ScopePlan } {
  let result
  try {
    result = gitChanges(options.changedSince as string, process.cwd())
  } catch (error) {
    if (error instanceof ChangeScopeError) throw new UsageError(error.message)
    throw error
  }
  const candidates: Candidate[] = inputs.map((file) => ({
    file,
    configFile: options.noConfig ? undefined : (options.config ?? discoverConfig(file)),
    environments: [...explicit.map((entry) => entry.file), ...(options.autoEnv ? findSiblingEnvironments(file) : [])],
  }))
  const shared = [
    ...explicit.map((entry) => entry.file),
    ...[
      options.deploymentPolicy ?? process.env.POSTSCOPE_DEPLOYMENT_POLICY,
      options.baseline ?? options.rebaseBaseline,
      options.manifest,
      options.config,
    ].filter((file): file is string => typeof file === 'string' && file.length > 0),
  ]
  const plan = planScope({
    base: options.changedSince as string,
    changes: result.changes,
    candidates,
    shared,
    include: options.include,
    exclude: options.exclude,
    root: result.root,
  })
  if (options.scopeReport) {
    const entry = (file: string) => {
      const refusal = checkInputBytes(fs.statSync(file).size, 'collection', file)
      return {
        file: path.relative(result.root, file).replace(/\\/g, '/'),
        ...(refusal ? {} : { sha256: sha256Hex(fs.readFileSync(file, 'utf8')) }),
      }
    }
    const rel = (file: string) => path.relative(result.root, file).replace(/\\/g, '/')
    fs.writeFileSync(
      options.scopeReport,
      `${JSON.stringify(
        {
          base: plan.base,
          scanned: plan.decisions.filter((d) => d.action === 'scan').map((d) => ({ ...entry(d.file), reason: d.reason })),
          skipped: plan.decisions.filter((d) => d.action === 'skip').map((d) => ({ ...entry(d.file), reason: d.reason })),
          deleted: plan.deleted.map(rel),
          excluded: plan.filtered.map(rel),
          ...(plan.sharedChange ? { sharedChange: plan.sharedChange } : {}),
          nothingToScan: plan.nothingToScan,
        },
        null,
        2
      )}\n`
    )
  }
  return { inputs: plan.decisions.filter((decision) => decision.action === 'scan').map((decision) => decision.file), plan }
}

function textReport(files: AnalyzedFile[], appVersion: string): string {
  const lines: string[] = []
  for (const { input, ctx } of files) {
    const counts = { critical: 0, warning: 0, info: 0 }
    ctx.findings.forEach((finding) => (counts[finding.severity] += 1))
    lines.push(`PostScope ${appVersion}  ${ctx.parsed.name}  (${input === '-' ? 'stdin' : input}, ${ctx.parsed.totalRequests} requests)`)
    if (ctx.parsed.environments?.length)
      lines.push(`Environments: ${ctx.parsed.environments.map((environment) => `${environment.name} (${environment.kind})`).join(', ')}`)
    for (const line of ctx.matrix ? matrixLines(ctx.matrix) : []) lines.push(`Matrix: ${line}`)
    for (const line of ctx.provenance?.coverage ? coverageLines(ctx.provenance.coverage).slice(1) : []) lines.push(`Coverage: ${line}`)
    if (ctx.provenance?.manifest) {
      const { selection, unresolved } = ctx.provenance.manifest
      lines.push(`Environment applied: ${selection.active ?? 'none'} (${selection.how})`)
      for (const item of unresolved) lines.push(`Unresolved: ${item}`)
    }
    lines.push(
      `Score ${ctx.score.total}/100 (grade ${ctx.score.grade}, security ${ctx.score.security}, hygiene ${ctx.score.hygiene})  ·  ${counts.critical} critical, ${counts.warning} warning, ${counts.info} info`
    )
    const labels = new Map(ctx.parsed.requests.map((r) => [r.id, r.folderPath.length ? `${r.folderPath.join(' / ')} / ${r.name}` : r.name]))
    for (const finding of ctx.findings) {
      lines.push(
        `  ${finding.severity.toUpperCase().padEnd(8)} ${finding.ruleId.padEnd(30)} ${finding.title}${finding.affected.length ? ` (${finding.affected.length})` : ''}`
      )
      for (const evidence of (finding.evidence ?? []).slice(0, 3)) {
        const where = evidence.requestId ? (labels.get(evidence.requestId) ?? evidence.requestId) : 'collection'
        lines.push(`           ↳ ${where}: ${evidence.location}${evidence.preview ? ` = ${evidence.preview}` : ''}`)
      }
    }
    for (const finding of files.find((file) => file.ctx === ctx)?.team?.findings ?? [])
      lines.push(
        `  ${finding.severity.toUpperCase().padEnd(8)} ${finding.ruleId.padEnd(30)} ${finding.title} (${finding.evidence.length}, team rule)`
      )
    if (ctx.compliance) {
      lines.push(`  By control (${FRAMEWORK_LABELS[ctx.compliance]}):`)
      for (const group of groupByControl(ctx.findings, ctx.compliance))
        lines.push(`    ${group.control.padEnd(10)} ${group.findings.map((finding) => finding.ruleId).join(', ')}`)
    }
    lines.push('')
  }
  return lines.join('\n')
}

/** Formats that are not built from one report context each get the sharing profile applied to their finished text. */
function withProfile(files: AnalyzedFile[], format: ReportFormat, text: string): string {
  return files.reduce((result, { ctx }) => applyReportProfile(format, result, ctx), text)
}

function render(files: AnalyzedFile[], format: Format, appVersion: string, failOn: FailOn): string {
  if (format === 'text') return withProfile(files, 'markdown', textReport(files, appVersion))
  if (format === 'markdown') return files.map(({ ctx }) => buildMarkdownReport(ctx)).join('\n\n---\n\n')
  if (format === 'html') return withProfile(files, 'html', renderHtmlReports(files.map(({ ctx }) => ctx)))
  if (format === 'identity-csv') return files.map(({ ctx }) => buildReport('identity-csv', ctx)).join('\r\n')
  if (format === 'junit')
    return withProfile(
      files,
      'markdown',
      buildJunitReport(
        files.map(({ ctx }) => ctx),
        { failOn }
      )
    )
  if (format === 'json') {
    const reports = files.map(({ ctx, team }) => ({
      ...(JSON.parse(buildJsonReport(ctx)) as object),
      ...(team ? { teamRules: team } : {}),
    }))
    return JSON.stringify(reports.length === 1 ? reports[0] : reports, null, 2)
  }
  const logs = files.map(({ ctx }) => JSON.parse(buildSarifReport(ctx)) as { runs: unknown[] })
  const merged = { ...logs[0], runs: logs.flatMap((log) => log.runs) }
  return JSON.stringify(merged, null, 2)
}

function failingFindings(findings: Finding[], failOn: FailOn): Finding[] {
  if (failOn === 'none') return []
  return findings.filter((finding) => severityRank(finding.severity) <= severityRank(failOn))
}

const POLICY_HELP = `Usage: postscope policy explain [--config <file>] [--deployment-policy <file>] [--json]

Prints the resolved policy and the layer that decided each setting.
`

/** `postscope policy explain`: the same resolution a scan uses, with the source of every setting. */
function runPolicy(argv: string[]): number {
  try {
    if (argv[0] !== 'explain') throw new UsageError(POLICY_HELP)
    let config: string | undefined
    let deploymentPolicy: string | undefined
    let json = false
    for (let i = 1; i < argv.length; i += 1) {
      if (argv[i] === '--config') config = argv[++i]
      else if (argv[i] === '--deployment-policy') deploymentPolicy = argv[++i]
      else if (argv[i] === '--json') json = true
      else throw new UsageError(`Unknown option "${argv[i]}"`)
    }
    const file = config ?? discoverConfig('-')
    const policy = effectivePolicy({ audit: {}, deploymentPolicy }, file ? loadProjectConfig(file) : undefined, file)
    process.stdout.write(json ? `${JSON.stringify(policy, null, 2)}\n` : `${explanationLines(policy.explanation).join('\n')}\n`)
    return 0
  } catch (error) {
    process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`)
    return 2
  }
}

/** `postscope diagnostics`: one `file:line:column: severity RULE: message` line per problem, for editor tasks. */
function runDiagnostics(argv: string[]): number {
  try {
    const json = argv.includes('--json')
    const inputs = argv.filter((arg) => arg !== '--json')
    if (!inputs.length || inputs.some((arg) => arg.startsWith('-')))
      throw new UsageError('Usage: postscope diagnostics [--json] <collection.json | openapi.yaml | bruno folder ...>')
    const found: Diagnostic[] = inputs.flatMap((input) => {
      const file = discoverConfig(input)
      const config = file ? loadProjectConfig(file) : undefined
      return diagnose(input, effectivePolicy({ audit: {} }, config, file).audit)
    })
    process.stdout.write(json ? `${JSON.stringify(found, null, 2)}\n` : found.map((d) => `${diagnosticLine(d)}\n`).join(''))
    return found.some((d) => d.severity === 'error') ? 1 : 0
  } catch (error) {
    process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`)
    return 2
  }
}

const SUMMARIZE_HELP = `PostScope summarize: write a pull request summary from a JSON report that another job uploaded.

Usage: postscope summarize <report.json> [--output <file>] [--max-findings <1-50>]

The report is treated as untrusted data. Only a fixed set of fields is read, every value is escaped, and nothing in the file
is run or fetched. Use it in a separate, privileged step that never checks out or executes the pull request's code.
`

/** `postscope summarize`: a bounded, escaped Markdown summary of an uploaded report. Exit 0 on success, 2 on a refusal. */
function runSummarize(argv: string[]): number {
  let input: string | undefined
  let output: string | undefined
  let maxFindings: number | undefined
  try {
    for (let i = 0; i < argv.length; i += 1) {
      const arg = argv[i]
      if (arg === '-h' || arg === '--help') {
        process.stdout.write(SUMMARIZE_HELP)
        return 0
      }
      if (arg === '-o' || arg === '--output') output = argv[++i]
      else if (arg === '--max-findings') maxFindings = Number(argv[++i])
      else if (arg.startsWith('-')) throw new UsageError(`Unknown option "${arg}"`)
      else if (input === undefined) input = arg
      else throw new UsageError('Give one report file.')
    }
    if (!input) throw new UsageError('Give the report file to summarize.')
    if (output === undefined && argv.includes('--output')) throw new UsageError('Missing value for --output')
    if (maxFindings !== undefined && (!Number.isInteger(maxFindings) || maxFindings < 1 || maxFindings > 50))
      throw new UsageError('--max-findings must be 1 to 50.')
    if (fs.statSync(input).size > MAX_ARTIFACT_BYTES) throw new UsageError('The report artifact is too large.')
    const result = summarizeReport(fs.readFileSync(input, 'utf8'), { maxFindings })
    if (!result.ok) throw new UsageError(result.problem)
    if (output) fs.writeFileSync(output, result.markdown)
    else process.stdout.write(result.markdown)
    return 0
  } catch (error) {
    process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`)
    return 2
  }
}

const FETCH_HELP = `PostScope fetch postman: download one Postman collection so it can be scanned offline afterwards.

Usage: postscope fetch postman --collection <id> --output <file> [--metadata <file>] [--key-env <NAME>]

This is the only command that makes a network request, and it never runs unless you call it. Scan, diff, summarize and repair
work from local files only.

Options:
      --collection <id>      The collection id or uid shown in Postman
  -o, --output <file>        Where to write the collection (a Postman export)
      --metadata <file>      Where to write the source id, digest, revision and time (default: <output>.fetch.json)
      --key-env <NAME>       Environment variable that holds the API key (default: ${DEFAULT_KEY_ENV})
      --key-file <file>      Read the key from a protected file instead (not a link, owner only where permissions exist)
      --region <us|eu>       Postman region (default: us). Only the two Postman API hosts are ever contacted
      --overwrite            Replace an output file that was edited after it was downloaded
      --verbose              Print each step (host and status) to stderr; the key never appears

The API key is read from the environment only, never from an argument, and is never written to the collection, the metadata
or any message.
`

function fileDigestOf(text: string): string {
  return `sha256:${createHash('sha256').update(text).digest('hex')}`
}

function readSourceRecord(file: string): SourceRecord | null {
  try {
    return parseSourceRecord(JSON.parse(fs.readFileSync(file, 'utf8')))
  } catch {
    return null
  }
}

/** `postscope fetch status <file>`: whether a fetched collection is still the downloaded source. Exit 0 when current, 1 otherwise. Works offline. */
function runFetchStatus(argv: string[]): number {
  let file: string | undefined
  let metadata: string | undefined
  let maxAge = DEFAULT_MAX_AGE_HOURS
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--metadata') metadata = argv[++i]
    else if (arg === '--max-age-hours') maxAge = Number(argv[++i])
    else if (arg.startsWith('-')) throw new UsageError(`Unknown option "${arg}"`)
    else if (file === undefined) file = arg
    else throw new UsageError('Give one collection file.')
  }
  if (!file) throw new UsageError('Give the collection file to check.')
  if (!Number.isFinite(maxAge) || maxAge <= 0) throw new UsageError('--max-age-hours must be a positive number.')
  const record = readSourceRecord(metadata ?? `${file}.fetch.json`)
  if (!record) {
    process.stdout.write('No fetch record was found, so this file is not known to come from a fetched source.\n')
    return 1
  }
  const assessment = assessSource(record, fileDigestOf(fs.readFileSync(file, 'utf8')), new Date(), maxAge)
  process.stdout.write(`${assessment.lines.join('\n')}\nStatus: ${assessment.state}\n`)
  return assessment.state === 'current' ? 0 : 1
}

/** `postscope fetch postman`: a deliberate, single request for one collection. Exit 0 on success, 2 on a refusal. */
async function runFetch(argv: string[]): Promise<number> {
  let id: string | undefined
  let output: string | undefined
  let metadataPath: string | undefined
  let keyEnv = DEFAULT_KEY_ENV
  let keyFile: string | undefined
  let region: string | undefined
  let verbose = false
  let overwrite = false
  let apiKey = ''
  try {
    if (argv.includes('-h') || argv.includes('--help')) {
      process.stdout.write(FETCH_HELP)
      return 0
    }
    if (argv[0] === 'status') return runFetchStatus(argv.slice(1))
    if (argv[0] !== 'postman') throw new UsageError('Use "postscope fetch postman --collection <id> --output <file>".')
    for (let i = 1; i < argv.length; i += 1) {
      const arg = argv[i]
      if (arg === '--collection') id = argv[++i]
      else if (arg === '-o' || arg === '--output') output = argv[++i]
      else if (arg === '--metadata') metadataPath = argv[++i]
      else if (arg === '--key-env') keyEnv = argv[++i] ?? ''
      else if (arg === '--key-file') keyFile = argv[++i]
      else if (arg === '--region') region = argv[++i]
      else if (arg === '--verbose') verbose = true
      else if (arg === '--overwrite') overwrite = true
      else if (arg === '--key' || arg === '--api-key' || arg === '--token')
        throw new UsageError('The API key is not accepted as an argument. Put it in an environment variable and use --key-env.')
      else throw new UsageError(`Unknown option "${arg}"`)
    }
    if (!id) throw new UsageError('Give --collection <id>.')
    if (!output) throw new UsageError('Give --output <file>.')
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(keyEnv)) throw new UsageError('--key-env must be an environment variable name.')
    if (keyFile !== undefined) {
      const read = readKeyFile(keyFile)
      if (!read.ok) throw new UsageError(read.problem)
      apiKey = read.key
    } else {
      apiKey = process.env[keyEnv] ?? ''
      if (!apiKey) throw new UsageError(`The environment variable ${keyEnv} is not set.`)
    }
    const metaFile = metadataPath ?? `${output}.fetch.json`
    const previous = readSourceRecord(metaFile)
    const existing = fs.existsSync(output) ? fs.readFileSync(output, 'utf8') : null
    if (existing !== null && previous?.fileDigest !== undefined && fileDigestOf(existing) !== previous.fileDigest && !overwrite)
      throw new UsageError(
        `${output} was changed after it was downloaded. Fetching now would replace those changes; pass --overwrite to do that, or write to another file.`
      )
    if (existing !== null && previous === null && !overwrite)
      throw new UsageError(`${output} already exists and has no fetch record. Pass --overwrite to replace it.`)
    const result = await fetchPostmanCollection({
      id,
      apiKey,
      region,
      debug: verbose ? (line) => process.stderr.write(`fetch: ${line}\n`) : undefined,
    })
    if (!result.ok) {
      process.stderr.write(`Error: ${scrub(result.problem, apiKey)}
`)
      return FETCH_EXIT_CODES[result.kind]
    }
    const reconciled = reconcileFetch(previous, result.metadata)
    if (reconciled.revision === 'same' && existing !== null && fileDigestOf(existing) === previous?.fileDigest) {
      // Nothing new: keep the file and the earlier revision, only note that the source was checked again.
      fs.writeFileSync(metaFile, `${JSON.stringify(reconciled.record, null, 2)}\n`)
      process.stderr.write(`Unchanged since ${previous?.fetchedAt}: ${id} (${result.metadata.digest}). ${output} was left as it is.\n`)
      return 0
    }
    fs.writeFileSync(output, result.text)
    fs.writeFileSync(metaFile, `${JSON.stringify(reconciled.record, null, 2)}\n`)
    process.stderr.write(
      `Fetched ${id} (${result.metadata.bytes} bytes, ${result.metadata.digest}) to ${output}${reconciled.revision === 'new' ? ' (the source changed)' : ''}\n`
    )
    return 0
  } catch (error) {
    process.stderr.write(`Error: ${scrub(error instanceof Error ? error.message : String(error), apiKey)}\n`)
    return 2
  }
}

const DIFF_HELP = `PostScope diff: compare two versions of a Postman collection.

Usage: postscope diff <old.json> <new.json> [options]

Requests are matched by id, then by method and URL (so a rename is not a change of request). Findings are matched by
occurrence, so only findings that really appeared or disappeared are listed. Library records are accepted.

Options:
  -f, --format <text|json|markdown>        Output format (default: text)
  -o, --output <file>                      Write the comparison to a file instead of stdout
      --fail-on-new <critical|warning|info|none>
                                           Exit 1 when a finding at or above this severity is new (default: critical)
      --disable <RULE,RULE>                Disable rules for both collections
      --severity <RULE=level,...>          Override rule severities for both collections
      --config <file>                      Project config (default: the nearest .postscope.json above each file)
      --no-config                          Ignore any .postscope.json
  -q, --quiet                              Only print the comparison (no summary on stderr)
  -h, --help                               Show this help

Exit codes: 0 passed, 1 new findings at or above --fail-on-new, 2 usage or input error.
`

type DiffFormat = 'text' | 'json' | 'markdown'

interface DiffOptions {
  before: string
  after: string
  format: DiffFormat
  output?: string
  failOnNew: FailOn
  audit: AuditOptions
  config?: string
  noConfig: boolean
  deploymentPolicy?: string
  quiet: boolean
}

function parseDiffArgs(argv: string[]): DiffOptions | 'help' {
  const paths: string[] = []
  const disabled: string[] = []
  const overrides: Record<string, string> = {}
  const options: Omit<DiffOptions, 'before' | 'after' | 'audit'> = { format: 'text', failOnNew: 'critical', noConfig: false, quiet: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    const value = () => {
      const next = argv[++i]
      if (next === undefined) throw new UsageError(`Missing value for ${arg}`)
      return next
    }
    switch (arg) {
      case '-h':
      case '--help':
        return 'help'
      case '-f':
      case '--format': {
        const format = value()
        if (!['text', 'json', 'markdown'].includes(format))
          throw new UsageError(`Unknown diff format "${format}" (use text, json or markdown)`)
        options.format = format as DiffFormat
        break
      }
      case '-o':
      case '--output':
        options.output = value()
        break
      case '--fail-on-new': {
        const level = value()
        if (level !== 'none' && !isSeverity(level)) throw new UsageError(`Unknown --fail-on-new level "${level}"`)
        options.failOnNew = level as FailOn
        break
      }
      case '--disable':
        disabled.push(
          ...value()
            .split(',')
            .map((rule) => rule.trim().toUpperCase())
            .filter(Boolean)
        )
        break
      case '--severity':
        for (const pair of value().split(',')) {
          const [rule, level] = pair.split('=').map((part) => part.trim())
          if (!rule || !level || !isSeverity(level)) throw new UsageError(`Invalid --severity entry "${pair}"`)
          overrides[rule.toUpperCase()] = level
        }
        break
      case '--config':
        options.config = value()
        break
      case '--no-config':
        options.noConfig = true
        break
      case '--deployment-policy':
        options.deploymentPolicy = value()
        break
      case '-q':
      case '--quiet':
        options.quiet = true
        break
      default:
        if (arg.startsWith('-')) throw new UsageError(`Unknown option "${arg}"`)
        paths.push(arg)
    }
  }
  const known = new Set<string>(RULE_LIST.map((rule) => rule.id))
  const unknownRules = [...disabled, ...Object.keys(overrides)].filter((rule) => !known.has(rule))
  if (unknownRules.length) throw new UsageError(`Unknown rule id(s): ${unknownRules.join(', ')}`)
  if (paths.length !== 2) throw new UsageError('Provide exactly two collection files: the old one and the new one.')
  if (options.config && options.noConfig) throw new UsageError('Use either --config or --no-config, not both.')
  return {
    ...options,
    before: paths[0],
    after: paths[1],
    audit: sanitizeAuditOptions({ disabledRules: disabled, severityOverrides: overrides }),
  }
}

function runDiff(argv: string[], appVersion: string): number {
  let options: DiffOptions | 'help'
  try {
    options = parseDiffArgs(argv)
  } catch (error) {
    process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n\n${DIFF_HELP}`)
    return 2
  }
  if (options === 'help') {
    process.stdout.write(DIFF_HELP)
    return 0
  }

  let output: string
  let newFindings: number
  try {
    // Reuses the scan pipeline, so config, suppressions, severity overrides and library records behave the same way.
    const scanOptions: CliOptions = {
      inputs: [],
      format: 'json',
      formatGiven: true,
      reports: [],
      include: [],
      exclude: [],
      failOn: 'none',
      audit: options.audit,
      environments: [],
      autoEnv: false,
      noConfig: options.noConfig,
      config: options.config,
      deploymentPolicy: options.deploymentPolicy,
      requireGoverned: false,
      requireCompleteAnalysis: false,
      quiet: true,
      redactPii: false,
      internalIdentifiers: [],
    }
    const [older, newer] = [options.before, options.after].map((input) => analyzeFile(input, scanOptions, appVersion, []).result.ctx)
    const comparison = compareCollections(older, newer)
    output =
      options.format === 'json'
        ? buildComparisonJson(comparison, appVersion)
        : options.format === 'markdown'
          ? buildComparisonMarkdown(comparison)
          : buildComparisonText(comparison)
    newFindings = newFindingsAtOrAbove(comparison, options.failOnNew).length
    if (!options.quiet) {
      const { scoreDelta, findings } = comparison
      process.stderr.write(
        `PostScope diff: score ${comparison.before.score} -> ${comparison.after.score} (${scoreDelta.total > 0 ? '+' : ''}${scoreDelta.total}), ${findings.added.length} new and ${findings.resolved.length} resolved finding(s)\n`
      )
    }
  } catch (error) {
    process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`)
    return 2
  }

  if (options.output) fs.writeFileSync(options.output, output)
  else process.stdout.write(output.endsWith('\n') ? output : `${output}\n`)
  const passed = newFindings === 0
  if (!options.quiet)
    process.stderr.write(
      passed ? 'PostScope: PASS\n' : `PostScope: FAIL (${newFindings} new finding(s) at or above "${options.failOnNew}")\n`
    )
  return passed ? 0 : 1
}

const DOCTOR_HELP = `PostScope doctor: check the effective deployment settings of the server.

Usage: postscope doctor [options]

Reads the same environment and .env file as the server and reports the deployment type (browser only, isolated team or
authenticated team), the effective settings that carry no secret and anything unsafe. Passwords, keys and identifiers
are never printed; they appear only as "set" or as a count.

Options:
      --json      Print the report as JSON
      --strict    Exit with 1 on warnings too (default: only on errors)
  -h, --help      Show this help

Exit codes: 0 no errors, 1 the server would refuse to start or a setting is unusable, 2 usage error.
`

const REPAIR_HELP = `Usage: postscope repair <collection.json> [options]

Previews, plans and applies repairs without touching the source file.

  (default)                 dry run: print the exact masked changes and write nothing
  --select <default|all|ID,ID>   fixes to include (default: the safe defaults)
  --plan <file>             also write a nonsecret plan file (never overwritten without --force)
  --apply <plan.json>       apply a plan to the collection it was made for (needs --output)
  --output <file>           where the repaired collection is written (never the source unless --in-place --force)
  --in-place                allow --output to be the source file; needs --force
  --force                   allow overwriting an existing plan or output file
  --config <file> | --no-config   project config, as for scans

Exit codes: 0 done, 1 refused (changed input, changed policy, conflict or failed verification), 2 usage.
`

interface RepairCliOptions {
  input?: string
  select: 'default' | 'all' | string[]
  plan?: string
  apply?: string
  output?: string
  inPlace: boolean
  force: boolean
  config?: string
  noConfig: boolean
}

function parseRepairArgs(argv: string[]): RepairCliOptions | 'help' {
  const options: RepairCliOptions = { select: 'default', inPlace: false, force: false, noConfig: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    const value = () => {
      const next = argv[(index += 1)]
      if (next === undefined) throw new UsageError(`${arg} needs a value`)
      return next
    }
    if (arg === '-h' || arg === '--help') return 'help'
    else if (arg === '--select') {
      const raw = value()
      options.select = raw === 'default' || raw === 'all' ? raw : raw.split(',').filter(Boolean)
    } else if (arg === '--plan') options.plan = value()
    else if (arg === '--apply') options.apply = value()
    else if (arg === '--output') options.output = value()
    else if (arg === '--config') options.config = value()
    else if (arg === '--no-config') options.noConfig = true
    else if (arg === '--in-place') options.inPlace = true
    else if (arg === '--force') options.force = true
    else if (arg.startsWith('-')) throw new UsageError(`unknown option ${arg}`)
    else if (options.input === undefined) options.input = arg
    else throw new UsageError('repair takes one collection')
  }
  if (!options.input) throw new UsageError('a collection file is required')
  if (options.apply && !options.output) throw new UsageError('--apply needs --output')
  if (options.output && !options.apply) throw new UsageError('--output is only used with --apply')
  return options
}

/** Writes a new file; an existing one is replaced only with `--force`. */
function writeProtected(file: string, text: string, force: boolean): void {
  try {
    // `wx` fails when the file exists, so there is no separate check that could go stale.
    fs.writeFileSync(file, text, { flag: force ? 'w' : 'wx' })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    throw new RepairPlanError(`${file} already exists; use --force to replace it`)
  }
}

function runRepair(argv: string[], appVersion: string): number {
  let options: RepairCliOptions | 'help'
  try {
    options = parseRepairArgs(argv)
  } catch (error) {
    process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}

${REPAIR_HELP}`)
    return 2
  }
  if (options === 'help') {
    process.stdout.write(REPAIR_HELP)
    return 0
  }
  try {
    const input = options.input as string
    const rawText = fs.readFileSync(input, 'utf8')
    const configFile = options.noConfig ? undefined : (options.config ?? discoverConfig(input))
    const policy = effectivePolicy({ audit: {} }, configFile ? loadProjectConfig(configFile) : undefined)
    if (options.apply) {
      const output = path.resolve(options.output as string)
      if (output === path.resolve(input) && !(options.inPlace && options.force))
        throw new RepairPlanError('--output is the source file; use --in-place --force to replace it')
      const applied = applyRepairPlanFile(
        rawText,
        parseRepairPlanFile(fs.readFileSync(options.apply, 'utf8')),
        policy.audit,
        policy.weights
      )
      writeProtected(output, applied.text, options.force)
      process.stderr
        .write(`Repair: wrote ${options.output} (${applied.verification.verdict}: ${applied.verification.fixed.length} fixed, ${applied.verification.remaining.length} remaining, ${applied.verification.introduced.length} introduced)
`)
      return 0
    }
    const { file, report, conflicts } = createRepairPlanFile(
      rawText,
      policy.audit,
      { select: options.select },
      appVersion,
      path.basename(input),
      policy.weights
    )
    process.stdout.write(`${report}
`)
    for (const conflict of conflicts)
      process.stderr.write(`Conflict: ${conflict.reason}
`)
    if (options.plan) {
      writeProtected(
        options.plan,
        `${JSON.stringify(file, null, 2)}
`,
        options.force
      )
      process.stderr.write(`Repair: wrote plan ${options.plan} for input sha256 ${file.input.sha256.slice(0, 12)}
`)
    }
    process.stderr.write('Repair: dry run, no source file was written.\n')
    return conflicts.length ? 1 : 0
  } catch (error) {
    process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}
`)
    return error instanceof RepairPlanError || error instanceof RepairConflictError ? 1 : 2
  }
}

function runDoctor(argv: string[]): number {
  let json = false
  let strict = false
  for (const arg of argv) {
    if (arg === '--json') json = true
    else if (arg === '--strict') strict = true
    else if (arg === '-h' || arg === '--help') {
      process.stdout.write(DOCTOR_HELP)
      return 0
    } else {
      process.stderr.write(`Error: unknown option "${arg}"\n\n${DOCTOR_HELP}`)
      return 2
    }
  }
  const report = inspectDeployment()
  process.stdout.write(json ? `${JSON.stringify(report, null, 2)}\n` : formatDoctorReport(report))
  const failing = report.issues.some((issue) => issue.level === 'error' || (strict && issue.level === 'warning'))
  return failing ? 1 : 0
}

export function main(argv: string[]): number {
  const appVersion = readVersion()
  if (argv[0] === 'diff') return runDiff(argv.slice(1), appVersion)
  if (argv[0] === 'doctor') return runDoctor(argv.slice(1))
  if (argv[0] === 'summarize') return runSummarize(argv.slice(1))
  if (argv[0] === 'policy') return runPolicy(argv.slice(1))
  if (argv[0] === 'init') {
    const result = runInit(argv.slice(1), readVersion())
    process[result.code ? 'stderr' : 'stdout'].write(result.output)
    return result.code
  }
  if (argv[0] === 'diagnostics') return runDiagnostics(argv.slice(1))
  if (argv[0] === 'repair') return runRepair(argv.slice(1), appVersion)
  let options: ReturnType<typeof parseArgs>
  try {
    options = parseArgs(argv)
  } catch (error) {
    process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n\n${HELP}`)
    return 2
  }
  if (options === 'help') {
    process.stdout.write(HELP)
    return 0
  }
  if (options === 'version') {
    process.stdout.write(`${appVersion}\n`)
    return 0
  }
  if (options === 'rules') {
    for (const rule of RULE_LIST)
      process.stdout.write(
        `${rule.id.padEnd(30)} ${rule.severity.padEnd(8)} ${rule.category.padEnd(9)} ${rule.pack.padEnd(12)} ${rule.title}\n`
      )
    return 0
  }

  const files: AnalyzedFile[] = []
  let scope: ScopePlan | undefined
  let previousBaseline: Baseline | undefined
  try {
    const explicit = options.environments
    const baselineFile = options.baseline ?? options.rebaseBaseline
    const baseline = baselineFile ? loadBaseline(baselineFile) : undefined
    previousBaseline = baseline
    let inputs = expandInputs(options.inputs)
    if (options.changedSince) {
      const scoped = applyChangedScope(inputs, options, explicit)
      inputs = scoped.inputs
      scope = scoped.plan
    }
    if (options.sanitize && inputs.length > 1) throw new UsageError('--sanitize works with a single input.')
    for (const input of inputs) {
      const extra = options.autoEnv
        ? findSiblingEnvironments(input)
            .filter((file) => !explicit.some((entry) => path.resolve(entry.file) === path.resolve(file)))
            .map((file) => ({ file, globals: /\.postman_globals\.json$/i.test(file) }))
        : []
      const environments = loadEnvironments([...explicit, ...extra])
      const { result, json } = analyzeFile(input, options, appVersion, environments, baseline)
      files.push(result)
      if (options.sanitize) {
        const { json: sanitized, redactedCount } = redactCollection(json, { scrubPii: options.redactPii })
        fs.writeFileSync(options.sanitize, JSON.stringify(sanitized, null, 2))
        if (!options.quiet) process.stderr.write(`Sanitized copy written to ${options.sanitize} (${redactedCount} value(s) replaced)\n`)
        for (const environment of environments) {
          const target = path.join(
            path.dirname(options.sanitize),
            `${environmentStem(environment.file)}.sanitized.postman_${environment.kind}.json`
          )
          const sanitizedEnvironment = redactEnvironment(environment.json)
          fs.writeFileSync(target, JSON.stringify(sanitizedEnvironment.json, null, 2))
          if (!options.quiet)
            process.stderr.write(
              `Sanitized ${environment.kind} written to ${target} (${sanitizedEnvironment.redactedCount} value(s) emptied)\n`
            )
        }
      }
    }
  } catch (error) {
    process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`)
    return 2
  }

  if (scope && !options.quiet) for (const line of scopeLines(scope)) process.stderr.write(`${line}\n`)
  if (scope?.nothingToScan) {
    if (!options.quiet) process.stderr.write('PostScope: PASS (nothing to scan)\n')
    return 0
  }
  try {
    for (const extra of options.reports) fs.writeFileSync(extra.file, render(files, extra.format, appVersion, options.failOn))
  } catch (error) {
    process.stderr.write(`Error: cannot write a report (${error instanceof Error ? error.message : String(error)})\n`)
    return 2
  }
  if (!options.reports.length || options.formatGiven || options.output) {
    const report = render(files, options.format, appVersion, options.failOn)
    if (options.output) fs.writeFileSync(options.output, report)
    else process.stdout.write(report.endsWith('\n') ? report : `${report}\n`)
  }
  if (options.reports.length && !options.quiet)
    process.stderr.write(`Reports: ${options.reports.map((item) => `${item.format} -> ${item.file}`).join(', ')} (one scan)\n`)

  const baselineTarget = options.writeBaseline ?? options.rebaseBaseline
  if (baselineTarget) {
    let existing: Baseline | undefined
    try {
      existing = fs.existsSync(baselineTarget) ? parseBaseline(JSON.parse(fs.readFileSync(baselineTarget, 'utf8'))) : undefined
    } catch {
      existing = undefined
    }
    const baseline = buildBaseline(
      files.flatMap((file) => file.beforeBaseline),
      new Date(),
      {
        sources: files.map((file) => file.ctx.parsed.name),
        policies: files.flatMap((file) => (file.ctx.provenance ? [file.ctx.provenance.policy.digest] : [])),
        engine: {
          version: appVersion,
          ruleset: files[0]?.ctx.provenance?.engine.ruleset.digest ?? '',
          contract: compactContract(currentRuleContract(), (text) => sha256Hex(text).slice(0, 8)),
        },
      }
    )
    if (options.rebaseBaseline && previousBaseline) {
      const delta = baselineDelta(previousBaseline.entries, baseline.entries)
      process.stderr.write(
        `Rebase: ${delta.added.length ? `adds ${delta.added.join(', ')}` : 'adds nothing'}; ${delta.removed.length ? `removes ${delta.removed.join(', ')}` : 'removes nothing'}\n`
      )
    }
    if (existing) {
      const change = compareBaselines(existing.entries, baseline.entries)
      for (const line of baselineReviewLines(change)) process.stderr.write(`Baseline review: ${line}\n`)
      // A governed run in CI does not update the accepted findings by itself: that is a reviewed decision.
      const governed = files.some((file) => file.ctx.provenance?.policy.mode === 'governed')
      if (governed && isCi() && (change.added.length > 0 || change.blanket)) {
        process.stderr.write(
          'Error: this deployment is governed, so a baseline that accepts more findings needs review. Propose it in PostScope or commit it through review.\n'
        )
        return 2
      }
    }
    try {
      fs.writeFileSync(baselineTarget, `${JSON.stringify(baseline, null, 2)}\n`)
    } catch (error) {
      process.stderr.write(`Error: cannot write baseline (${error instanceof Error ? error.message : String(error)})\n`)
      return 2
    }
    if (!options.quiet)
      process.stderr.write(`PostScope: baseline of ${baseline.entries.length} occurrence(s) written to ${baselineTarget}\n`)
    return 0
  }

  const failures = [
    ...files.flatMap(({ ctx }) => failingFindings(ctx.findings, options.failOn)),
    ...files
      .flatMap(({ team }) => team?.findings ?? [])
      .filter((finding) => options.failOn !== 'none' && severityRank(finding.severity) <= severityRank(options.failOn)),
  ]
  const lowScores = options.minScore === undefined ? [] : files.filter(({ ctx }) => ctx.score.total < (options.minScore ?? 0))
  const ungoverned = options.requireGoverned
    ? files.map(({ ctx }) => gateRefusal(ctx.provenance)).filter((reason): reason is string => reason !== null)
    : []
  const incomplete = options.requireCompleteAnalysis
    ? files
        .filter(({ ctx }) => ctx.provenance?.coverage?.analysis !== 'complete')
        .map(
          ({ ctx }) =>
            ctx.provenance?.coverage?.gaps.find((gap) => /parser warning|only checked|dynamic|host variable/.test(gap)) ??
            'coverage is unknown'
        )
    : []
  const matrixFailures = files.filter(({ ctx }) => ctx.matrix && ctx.matrix.overall !== 'pass')
  const passed =
    failures.length === 0 && lowScores.length === 0 && ungoverned.length === 0 && incomplete.length === 0 && matrixFailures.length === 0

  if (!options.quiet) {
    const suppressedCount = files.reduce(
      (total, { ctx }) => total + (ctx.suppressed ?? []).reduce((sum, finding) => sum + finding.suppressions.length, 0),
      0
    )
    const baselinedCount = files.reduce((total, { ctx }) => total + (ctx.baselined ?? 0), 0)
    for (const file of files) if (file.configFile) process.stderr.write(`Config: ${file.configFile}\n`)
    for (const { ctx } of files) if (ctx.provenance) process.stderr.write(`Scan: ${provenanceSummary(ctx.provenance)}\n`)
    for (const { ctx } of files)
      for (const item of ctx.provenance?.manifest?.unresolved ?? []) process.stderr.write(`Unresolved input: ${item}\n`)
    if (suppressedCount) process.stderr.write(`Suppressed: ${suppressedCount} occurrence(s) with a reviewed reason (not scored)\n`)
    if (baselinedCount) process.stderr.write(`Baseline: ${baselinedCount} known occurrence(s) hidden\n`)
    const reasons = [
      failures.length ? `${failures.length} finding(s) at or above "${options.failOn}"` : '',
      lowScores.length ? `${lowScores.length} collection(s) below score ${options.minScore}` : '',
      incomplete.length ? `incomplete analysis: ${[...new Set(incomplete)].join('; ')}` : '',
      ungoverned.length ? `not a governed result: ${[...new Set(ungoverned)].join('; ')}` : '',
    ].filter(Boolean)
    process.stderr.write(passed ? 'PostScope: PASS\n' : `PostScope: FAIL (${reasons.join('; ')})\n`)
  }
  return passed ? 0 : 1
}

/** True when this file is the program being run, also when started through a symlink such as node_modules/.bin/postscope. */
function isEntryPoint(): boolean {
  if (!process.argv[1]) return false
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
  }
}

const invokedDirectly = isEntryPoint()
/** Entry for commands that need the network. Everything else stays synchronous and offline. */
export async function mainAsync(argv: string[]): Promise<number> {
  if (argv[0] === 'batch') return batchCommand(argv.slice(1))
  if (argv[0] === 'fetch') return runFetch(argv.slice(1))
  return main(argv)
}

if (invokedDirectly)
  void mainAsync(process.argv.slice(2)).then(
    (code) => (process.exitCode = code),
    (error: unknown) => {
      // The message may quote the input, so only the kind of error is printed.
      process.stderr.write(
        `PostScope: unexpected error (code internal, ${error instanceof Error ? error.name : typeof error}). Run again with the same input to reproduce it.\n`
      )
      process.exitCode = 2
    }
  )
