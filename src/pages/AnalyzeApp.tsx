import { Suspense, useCallback, useState, useEffect, useMemo, useRef } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { DropZone } from '../components/DropZone'
import { DashboardShell } from '../components/layout/dashboard-shell'
import { POSTMAN_ONLY, type EnvironmentOption, type ExportFormat } from '../components/layout/app-header'
import { RequestSearchModal } from '../components/RequestSearchModal'
import { CollectionLibraryModal } from '../components/CollectionLibraryModal'
import { RuleSettingsDialog } from '../components/RuleSettingsDialog'
import { useToast } from '../components/ui/toaster'
import { PageFallback, lazyPage } from '../components/lazyPage'

// Pages are separate chunks: Recharts only loads with the Dashboard, and a page nobody opens is never downloaded.
const OverviewPage = lazyPage(() => import('./OverviewPage'), 'OverviewPage')
const RequestsPage = lazyPage(() => import('./RequestsPage'), 'RequestsPage')
const SecurityPage = lazyPage(() => import('./SecurityPage'), 'SecurityPage')
const HygienePage = lazyPage(() => import('./HygienePage'), 'HygienePage')
const ScorePage = lazyPage(() => import('./ScorePage'), 'ScorePage')
const BrunoRepairPanel = lazyPage(() => import('../components/BrunoRepairPanel'), 'BrunoRepairPanel')
const RepairPage = lazyPage(() => import('./RepairPage'), 'RepairPage')
const ComparePage = lazyPage(() => import('./ComparePage'), 'ComparePage')
const IdentityPage = lazyPage(() => import('./IdentityPage'), 'IdentityPage')
// The OpenAPI reader (and its YAML parser) loads only when the compare panel is opened.
const ContractPanel = lazyPage(() => import('../components/ContractPanel'), 'ContractPanel')
import type { ContractFile } from '../components/ContractPanel'
import { FormatChoiceDialog, type FormatChoiceOption } from '../components/FormatChoiceDialog'
import { checkInputBytes, checkInputText } from '../lib/inputLimits'
import { BRUNO_UPLOAD_REFUSAL, decideImport, type ImportDecision } from '../lib/importSelection'
import type { LoadedInput, SourceLocations } from '../lib/loadedInput'
import { adapterGaps, postmanAdapter, type AdapterInfo } from '../lib/formatAdapter'
import type { BrowserFile } from '../lib/bruno/browserReader'
import { toBrowserFiles } from '../lib/folderEntries'
import {
  analyzeCollectionText,
  analyzeInput,
  auditAgain,
  describeAnalysisError,
  disposeAnalysis,
  isAnalysisCancelled,
  type AnalysisResult,
  type AnalysisStage,
} from '../lib/analyzeCollection'
import { isCollectionJson, parseEnvironment } from '../lib/environment'
import {
  clearCollectionSession,
  isSessionRetentionEnabled,
  loadCollectionSession,
  saveCollectionSession,
  setSessionRetention,
} from '../lib/collectionSession'
import { takeRequestedOpen } from '../lib/teamProject'
import { getSavedCollection, listSavedCollections, saveToLibrary, type SavedCollectionMeta } from '../lib/collectionLibrary'
import { getStorageMode, setStorageMode, type StorageMode } from '../lib/storagePreferences'
import {
  getUploadConsentState,
  recordUploadConsent,
  revokeUploadConsent,
  uploadPolicyDigest,
  type ConsentState,
} from '../lib/uploadConsent'
import {
  canChoosePrivacyMode,
  canSaveToAppStorage,
  getForcedStorageMode,
  shouldPersistSession,
  shouldShowTeamLibrary,
  type LoggingMode,
} from '../lib/deploymentConfig'
import {
  clearAuditPreferences,
  resolveAuditPolicy,
  isCustomized,
  loadAuditPreferences,
  saveAuditPreferences,
} from '../lib/auditPreferences'
import { calculateScore, getActiveScoreWeights } from '../lib/scorer'
import { createRepairPlan } from '../lib/repairEngine'
import type { AuditOptions, Finding } from '../lib/auditor'
import type { SuppressedFinding } from '../lib/suppressions'
import { buildProvenance } from '../lib/provenance'
import type { PolicyLayer } from '../lib/policy'
import { getPolicy } from '../lib/teamApi'
import { getSelectedProject } from '../lib/teamProject'
import { resolveEnabledPacks } from '../lib/rulePacks'
import { buildCoverage } from '../lib/coverage'
import { clearSampleMarker } from '../lib/walkthrough'
import { analysisLimits } from '../lib/analysisLimits'
import { detectIdentitySignals } from '../lib/iam/signals'
import { buildReport, reportFileName, reportMimeType, safeFileStem, type ReportContext, type ReportFormat } from '../lib/reportExport'
import type { ReportPrivacy } from '../lib/reportPrivacy'
import { redactCollection, redactEnvironment } from '../lib/redaction'
import { isEmptyProfile } from '../lib/iam/types'
import { attachEvidencePointers } from '../lib/evidencePointers'
import { brunoReportLocations, brunoSourceText } from '../lib/brunoReport'
import { downloadTextFile } from '../lib/download'
import type { CompareInput } from '../lib/compare'
import type { ParsedCollection, ParsedRequest } from '../lib/parser'
import type { NavId } from '../components/layout/app-sidebar'
import { isSearchShortcut } from '../lib/keyboard'
import { buildAppPath, parseAppLocation, type AppLocation } from '../lib/appRoutes'

/** Upper bound for in-browser analysis; larger files risk exhausting tab memory. */

interface AnalyzeAppProps {
  loggingMode: LoggingMode
  /** Path the analyzer is mounted at (`/analyze`, or empty at the root); its pages are routes below it. */
  basePath?: string
  samplesPath?: string
  showGitHubLink?: boolean
  showFeedbackLink?: boolean
  feedbackUrl?: string
  appVersion?: string
  libraryAllowDelete?: boolean
  libraryEncrypted?: boolean
  libraryRedactSecrets?: boolean
  libraryRetentionDays?: number
  internalIdentifiers?: string[]
  auditPolicy?: AuditOptions
  /** `governed`: the audit policy is a set of minimums and local rule changes make a result a preview. */
  policyMode?: 'open' | 'governed'
  requiredRules?: string[]
}

const EMPTY_RULES: string[] = []
const EMPTY_POLICY: AuditOptions = {}
const NO_IDENTIFIERS: string[] = []
const COMPARE_NOTE_PREFIX = 'Comparing two collections'

export function AnalyzeApp({
  loggingMode,
  basePath = '',
  samplesPath = '/samples',
  showGitHubLink = true,
  showFeedbackLink = true,
  feedbackUrl = 'https://github.com/winksen/Postscope-App/issues/new',
  appVersion,
  libraryAllowDelete = true,
  libraryEncrypted = false,
  libraryRedactSecrets = false,
  libraryRetentionDays = 0,
  internalIdentifiers = NO_IDENTIFIERS,
  auditPolicy = EMPTY_POLICY,
  policyMode = 'open',
  requiredRules = EMPTY_RULES,
}: AnalyzeAppProps) {
  const { notify } = useToast()
  const navigate = useNavigate()
  const routerLocation = useLocation()
  const navigateRef = useRef(navigate)
  navigateRef.current = navigate
  const route = useMemo(
    () => parseAppLocation(routerLocation.pathname, routerLocation.search, basePath),
    [routerLocation.pathname, routerLocation.search, basePath]
  )
  const location: AppLocation = route ?? { page: 'overview' }
  const active: NavId = location.page
  /** Moves to another page, request or filter set. Filters replace the entry so back and forward step through pages. */
  const goTo = useCallback(
    (next: AppLocation, replace = false) => navigateRef.current(buildAppPath(basePath, next), { replace }),
    [basePath]
  )
  const setActive = useCallback((id: NavId) => goTo({ page: id }), [goTo])
  // An address that is not a page of the analyzer goes to the dashboard.
  useEffect(() => {
    if (!route) navigateRef.current(buildAppPath(basePath, { page: 'overview' }), { replace: true })
  }, [route, basePath])
  const [parsed, setParsed] = useState<ParsedCollection | null>(null)
  const [findings, setFindings] = useState<Finding[]>([])
  const [suppressed, setSuppressed] = useState<SuppressedFinding[]>([])
  /** What is on screen, in any format. `rawJson` and `environmentTexts` below are kept for a Postman input only. */
  const [loadedInput, setLoadedInput] = useState<LoadedInput | null>(null)
  const [adapter, setAdapter] = useState<AdapterInfo>(postmanAdapter.info)
  const [sourceLocations, setSourceLocations] = useState<SourceLocations | undefined>(undefined)
  /** Several collection formats were found in one import; the person chooses which one to analyze. */
  const [formatChoice, setFormatChoice] = useState<FormatChoiceOption[] | null>(null)
  /**
   * The OpenAPI description the loaded collection is compared with. It lives in this state only: it is not part of the
   * loaded input, the session copy, the library or any storage, and a refresh discards it.
   */
  const [contractFile, setContractFile] = useState<ContractFile | null>(null)
  const [contractOpen, setContractOpen] = useState(false)
  /** An OpenAPI file was opened before any collection; the panel opens once one is loaded. */
  const [contractPending, setContractPending] = useState(false)
  const contractPendingRef = useRef(false)
  contractPendingRef.current = contractPending
  const [rawJson, setRawJson] = useState<string | null>(null)
  const [originalRawJson, setOriginalRawJson] = useState<string | null>(null)
  /** Raw environment and globals exports loaded with the collection (kept for re-analysis and sanitized export). */
  const [environmentTexts, setEnvironmentTexts] = useState<string[]>([])
  const [currentLibraryId, setCurrentLibraryId] = useState<string | null>(null)
  const [savedCollections, setSavedCollections] = useState<SavedCollectionMeta[]>([])
  const [libraryOpen, setLibraryOpen] = useState(false)
  const [rulesOpen, setRulesOpen] = useState(false)
  const [search, setSearch] = useState('')
  const [searchOpen, setSearchOpen] = useState(false)
  const [landingLoading, setLandingLoading] = useState(false)
  /** The stage the running import has reached, shown next to the Cancel button. */
  const [analysisStage, setAnalysisStage] = useState<AnalysisStage | null>(null)
  /** Stops the running import; a new import replaces it. */
  const importController = useRef<AbortController | null>(null)
  /** Identifies the latest import, so a finished older one cannot clear the loading state of a newer one. */
  const importCounter = useRef(0)
  const [restoringSession, setRestoringSession] = useState(true)
  const [savingToLibrary, setSavingToLibrary] = useState(false)
  /** Older version used by the Compare page. It is analyzed with the current rule settings and never saved. */
  const [referenceRaw, setReferenceRaw] = useState<string | null>(null)
  const [reference, setReference] = useState<(CompareInput & { options: AuditOptions }) | null>(null)
  const [referenceLoading, setReferenceLoading] = useState(false)
  const [storageMode, setStorageModeState] = useState<StorageMode>(() => getStorageMode())
  // Consent covers one origin and one upload policy; a change to either asks again.
  const consentOrigin = typeof window === 'undefined' ? '' : window.location.origin
  const policyDigest = useMemo(
    () =>
      uploadPolicyDigest({
        loggingMode,
        redactsSecrets: libraryRedactSecrets,
        encrypted: libraryEncrypted,
        retentionDays: libraryRetentionDays,
      }),
    [loggingMode, libraryRedactSecrets, libraryEncrypted, libraryRetentionDays]
  )
  const [consentState, setConsentState] = useState<ConsentState>(() => getUploadConsentState(consentOrigin, policyDigest))
  useEffect(() => {
    setConsentState(getUploadConsentState(consentOrigin, policyDigest))
  }, [consentOrigin, policyDigest])
  const uploadConsent = consentState === 'accepted'
  const [userAuditPrefs, setUserAuditPrefs] = useState<AuditOptions | null>(() => loadAuditPreferences())

  // The published policy of the project in use (team deployments); nothing happens without a team project.
  const [projectPolicy, setProjectPolicy] = useState<PolicyLayer | undefined>(undefined)
  useEffect(() => {
    const projectId = getSelectedProject()
    if (!projectId) return
    let cancelled = false
    getPolicy(projectId)
      .then((state) => {
        if (!cancelled && state.published) setProjectPolicy(state.published.policy as PolicyLayer)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [])
  const resolvedPolicy = useMemo(
    () => resolveAuditPolicy(auditPolicy, userAuditPrefs, policyMode === 'governed', requiredRules, projectPolicy),
    [auditPolicy, userAuditPrefs, policyMode, requiredRules, projectPolicy]
  )
  const auditOptions = resolvedPolicy.audit
  const auditOptionsRef = useRef(auditOptions)
  auditOptionsRef.current = auditOptions
  const environmentTextsRef = useRef<string[]>([])
  environmentTextsRef.current = environmentTexts
  const parsedRef = useRef<ParsedCollection | null>(null)
  parsedRef.current = parsed
  const rawJsonRef = useRef<string | null>(null)
  rawJsonRef.current = rawJson
  const loadedInputRef = useRef<LoadedInput | null>(null)
  loadedInputRef.current = loadedInput
  /** Incremented for every analysis; results from superseded analyses are discarded. */
  const analysisSeq = useRef(0)
  /**
   * Counts every change to what is on screen: an import, a repair, a rule change and the choice of an environment.
   * An audit result is applied only when no later change has happened since it started.
   */
  const viewGeneration = useRef(0)
  /** The environment the person chose. The header shows it at once; the findings follow when their audit returns. */
  const [selectedEnvironment, setSelectedEnvironment] = useState<number | undefined>(undefined)
  const selectedEnvironmentRef = useRef<number | undefined>(undefined)
  const chooseEnvironment = useCallback((index: number | undefined) => {
    selectedEnvironmentRef.current = index
    setSelectedEnvironment(index)
  }, [])
  // An OpenAPI file opened on the import screen is compared with the first collection loaded after it.
  useEffect(() => {
    if (!contractPending || !parsed) return
    setContractPending(false)
    setContractOpen(true)
  }, [contractPending, parsed])
  const restoreAttempted = useRef(false)
  /** Reports for readers outside the organization replace names, hosts, paths and credentials. */
  const [externalProfile, setExternalProfile] = useState(false)
  /** The person chose to keep a copy for refresh; off until they turn it on. */
  const [keepSession, setKeepSession] = useState(() => isSessionRetentionEnabled())
  const keepSessionRef = useRef(keepSession)
  keepSessionRef.current = keepSession
  /** When the stored session copy expires, shown in the header so it is never a surprise. */
  const [sessionExpiresAt, setSessionExpiresAt] = useState<number | null>(null)

  useEffect(() => {
    if (sessionExpiresAt === null) return
    const timer = setTimeout(
      () => {
        clearCollectionSession()
        setSessionExpiresAt(null)
      },
      Math.max(0, sessionExpiresAt - Date.now())
    )
    return () => clearTimeout(timer)
  }, [sessionExpiresAt])

  const handleKeepSessionChange = useCallback((enabled: boolean) => {
    setSessionRetention(enabled)
    setKeepSession(enabled)
    if (!enabled) setSessionExpiresAt(null)
  }, [])

  useEffect(() => {
    const forced = getForcedStorageMode(loggingMode)
    if (forced) {
      setStorageMode(forced)
      setStorageModeState(forced)
      if (forced === 'incognito') clearCollectionSession()
    }
  }, [loggingMode])

  /**
   * Audits the collection on screen again in the analysis worker (rule settings or the selected environment changed).
   * The worker keeps the full parsed collection, so nothing is parsed again; if it was restarted the input is analyzed again.
   */
  const reaudit = useCallback(async (options: AuditOptions, activeEnvironment?: number) => {
    const result = await auditAgain(options, { activeEnvironment })
    if (result) return result
    const input = loadedInputRef.current
    if (input === null) return null
    if (input.format === 'postman') {
      const raw = rawJsonRef.current
      if (raw === null) return null
      return analyzeCollectionText(raw, options, { environments: environmentTextsRef.current, activeEnvironment })
    }
    return analyzeInput(input, options, { activeEnvironment })
  }, [])

  /**
   * Audits the collection on screen again with the latest rule settings and the environment the person chose. Only the
   * newest request may change the screen: an older one that returns late is dropped, so the findings always belong to
   * the settings and environment that are currently selected.
   */
  const refreshView = useCallback(
    (onApplied?: (result: AnalysisResult) => void, onError?: (error: unknown) => void) => {
      if (!parsedRef.current) return
      const generation = ++viewGeneration.current
      const seq = analysisSeq.current
      reaudit(auditOptionsRef.current, selectedEnvironmentRef.current)
        .then((result) => {
          // A newer import, repair, rule change or environment choice replaced this request while it ran.
          if (!result || seq !== analysisSeq.current || generation !== viewGeneration.current) return
          setParsed(result.parsed)
          setFindings(result.findings)
          setSuppressed(result.suppressed)
          setAdapter(result.adapter)
          setSourceLocations(result.sourceLocations)
          onApplied?.(result)
        })
        .catch((e) => (onError ?? console.error)(e))
    },
    [reaudit]
  )

  // Leaving the analyzer (logout, project switch, closing the tab view) releases the workers and their copies.
  useEffect(() => () => disposeAnalysis(), [])

  const lastAuditOptions = useRef(auditOptions)
  useEffect(() => {
    if (lastAuditOptions.current === auditOptions) return
    lastAuditOptions.current = auditOptions
    refreshView()
  }, [auditOptions, refreshView])

  useEffect(() => {
    if (referenceRaw === null) {
      setReference(null)
      disposeAnalysis(['reference'])
      return
    }
    // One request per input and rule settings. Replacing them aborts the previous request (its worker is replaced) and
    // its result, if it still arrives, is ignored.
    const controller = new AbortController()
    setReferenceLoading(true)
    analyzeCollectionText(referenceRaw, auditOptions, { slot: 'reference', signal: controller.signal })
      .then((result) => {
        if (!controller.signal.aborted) setReference({ parsed: result.parsed, findings: result.findings, options: auditOptions })
      })
      .catch((e) => {
        if (controller.signal.aborted || isAnalysisCancelled(e)) return
        console.error(e)
        setReferenceRaw(null)
        notify({ variant: 'error', title: 'Could not analyze the older version', description: describeAnalysisError(e) })
      })
      .finally(() => {
        if (!controller.signal.aborted) setReferenceLoading(false)
      })
    return () => controller.abort()
  }, [referenceRaw, auditOptions, notify])

  const handleStorageModeChange = useCallback(
    (mode: StorageMode) => {
      if (!canChoosePrivacyMode(loggingMode)) return
      setStorageMode(mode)
      setStorageModeState(mode)
      if (mode === 'incognito') clearCollectionSession()
    },
    [loggingMode]
  )

  const handleUploadConsentChange = useCallback(
    (accepted: boolean) => {
      if (accepted) recordUploadConsent(consentOrigin, policyDigest)
      else revokeUploadConsent()
      setConsentState(accepted ? 'accepted' : 'none')
    },
    [consentOrigin, policyDigest]
  )

  const refreshSavedCollections = useCallback(async () => {
    if (!shouldShowTeamLibrary(loggingMode)) {
      setSavedCollections([])
      return
    }
    try {
      setSavedCollections(await listSavedCollections())
    } catch (e) {
      console.error(e)
    }
  }, [loggingMode])

  useEffect(() => {
    void refreshSavedCollections()
  }, [loggingMode, refreshSavedCollections])

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (isSearchShortcut(e, document.querySelector('[role="dialog"]') !== null)) {
        e.preventDefault()
        setSearchOpen(true)
      }
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [])

  const notifyParseWarnings = useCallback(
    (collection: ParsedCollection) => {
      const warnings = collection.parseWarnings ?? []
      if (!warnings.length) return
      notify({
        title: 'Some items could not be read',
        description: `${warnings[0]}${warnings.length > 1 ? ` (+${warnings.length - 1} more)` : ''}`,
      })
    },
    [notify]
  )

  /**
   * Analyzes a loaded input and shows the dashboard. Returns false when a newer analysis superseded this one. Only a
   * Postman input sets `rawJson`, is kept for refresh and is saved to the library; any other format stays in the browser.
   */
  const applyInput = useCallback(
    async (input: LoadedInput, libraryId?: string | null, activeEnvironment?: number, restoring = false): Promise<boolean> => {
      const seq = ++analysisSeq.current
      viewGeneration.current += 1
      importController.current?.abort()
      const controller = new AbortController()
      importController.current = controller
      const analysis = await analyzeInput(input, auditOptionsRef.current, {
        activeEnvironment,
        signal: controller.signal,
        onProgress: (stage) => {
          if (seq === analysisSeq.current) setAnalysisStage(stage)
        },
      })
      if (seq !== analysisSeq.current) return false
      setAnalysisStage(null)
      chooseEnvironment(analysis.parsed.activeEnvironment)
      const p = analysis.parsed
      const f = analysis.findings
      const s = analysis.suppressed

      setParsed(p)
      setFindings(f)
      setSuppressed(s)
      setAdapter(analysis.adapter)
      setSourceLocations(analysis.sourceLocations)
      setLoadedInput(input)
      // An API description belongs to the collection it was chosen for. Only the one opened alone on the import screen
      // is kept for the collection loaded after it; any other new collection starts with a closed, empty panel.
      if (!contractPendingRef.current) {
        setContractFile(null)
        setContractOpen(false)
      }
      // A restored session keeps the page in the address; a new import starts on the dashboard.
      if (!restoring) goTo({ page: 'overview' })
      setSearch('')
      notifyParseWarnings(p)

      if (input.format !== 'postman') {
        setRawJson(null)
        setOriginalRawJson(null)
        setEnvironmentTexts([])
        setCurrentLibraryId(null)
        // Comparing with an older version is Postman only; a reference left from an earlier collection is dropped.
        setReferenceRaw(null)
        // A Bruno copy is kept in this tab only, without its environment files; it is never uploaded or saved to the library.
        // A restored copy is already stored as it was saved (including the note that its environments were left out).
        if (!restoring && shouldPersistSession(loggingMode, storageMode, keepSessionRef.current)) {
          const expiresAt = saveCollectionSession(input, p.name)
          if (expiresAt === null) {
            notify({ title: 'Collection not kept for refresh', description: 'It is larger than the browser session storage limit.' })
          } else setSessionExpiresAt(expiresAt)
        }
        return true
      }
      const raw = input.rawJson
      const environments = input.environments
      setRawJson(raw)
      setOriginalRawJson(raw)
      setEnvironmentTexts(environments)

      if (shouldPersistSession(loggingMode, storageMode, keepSessionRef.current)) {
        const expiresAt = saveCollectionSession(raw, p.name, environments, p.activeEnvironment)
        if (expiresAt === null) {
          notify({ title: 'Collection not kept for refresh', description: 'It is larger than the browser session storage limit.' })
        } else setSessionExpiresAt(expiresAt)
      }

      if (libraryId) {
        setCurrentLibraryId(libraryId)
      } else if (canSaveToAppStorage(loggingMode, storageMode, uploadConsent)) {
        try {
          const meta = await saveToLibrary(raw, p.name, p.requests.length)
          if (seq !== analysisSeq.current) return true
          setCurrentLibraryId(meta.id)
          await refreshSavedCollections()
        } catch (e) {
          console.error(e)
          setCurrentLibraryId(null)
          notify({
            variant: 'error',
            title: 'Could not save to the team library',
            description: e instanceof Error ? e.message : 'The collection was analyzed but not stored.',
          })
        }
      } else {
        setCurrentLibraryId(null)
      }
      return true
    },
    [loggingMode, storageMode, uploadConsent, refreshSavedCollections, notify, notifyParseWarnings, goTo, chooseEnvironment]
  )

  /** Analyzes a Postman collection given as raw JSON (restored session, library record). */
  const applyCollectionJson = useCallback(
    (raw: string, libraryId?: string | null, environments: string[] = [], activeEnvironment?: number, restoring = false) =>
      applyInput({ format: 'postman', rawJson: raw, environments }, libraryId, activeEnvironment, restoring),
    [applyInput]
  )

  useEffect(() => {
    if (restoreAttempted.current) return
    restoreAttempted.current = true
    // The storage choice in hybrid mode is not remembered across a refresh, so a kept copy is restored whenever the
    // person opted in and the deployment allows copies; anything else is removed rather than left behind.
    if (!keepSessionRef.current || loggingMode === 'off') {
      clearCollectionSession()
      setRestoringSession(false)
      return
    }
    const session = loadCollectionSession()
    if (!session) {
      setRestoringSession(false)
      return
    }
    // A deployment that now requires every collection to be uploaded cannot open a Bruno copy kept under another mode.
    if (session.input.format !== 'postman' && loggingMode === 'on') {
      clearCollectionSession()
      setRestoringSession(false)
      notify({ variant: 'error', title: 'Bruno needs a different deployment', description: BRUNO_UPLOAD_REFUSAL })
      return
    }
    setSessionExpiresAt(session.expiresAt ?? null)
    const restore =
      session.input.format === 'postman'
        ? applyCollectionJson(session.input.rawJson, null, session.input.environments, session.activeEnvironment, true)
        : applyInput(session.input, null, undefined, true).then((applied) => {
            if (applied && session.note) notify({ title: 'About this collection', description: session.note })
            return applied
          })
    void restore
      .catch((e) => {
        console.error(e)
        clearCollectionSession()
      })
      .finally(() => setRestoringSession(false))
    // Restore exactly once on mount; later dependency changes must not re-import the session.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const importBlockedByConsent = useCallback(() => {
    if (canChoosePrivacyMode(loggingMode) && storageMode === 'history' && !canSaveToAppStorage(loggingMode, storageMode, uploadConsent)) {
      notify({
        variant: 'error',
        title: 'Upload warning not accepted',
        description: 'Accept the upload warning before saving a collection to app history.',
      })
      return true
    }
    return false
  }, [loggingMode, storageMode, uploadConsent, notify])

  /** Imports a loaded input. `olderRaw` is the older of two Postman collections, opened on the Compare page. */
  const runInputImport = useCallback(
    (input: LoadedInput, olderRaw?: string) => {
      const importToken = ++importCounter.current
      setLandingLoading(true)
      void applyInput(input, null)
        .then((applied) => {
          // Two collections were dropped: the first is the older version, the second opens as the current one.
          if (applied && olderRaw !== undefined) {
            setReferenceRaw(olderRaw)
            setActive('compare')
          }
        })
        .catch((e) => {
          // A cancelled or replaced import is not a failure.
          if (isAnalysisCancelled(e)) return
          console.error(e)
          notify({ variant: 'error', title: 'Import failed', description: describeAnalysisError(e) })
        })
        .finally(() => {
          if (importToken !== importCounter.current) return
          setLandingLoading(false)
          setAnalysisStage(null)
        })
    },
    [applyInput, notify, setActive]
  )

  const runImport = useCallback(
    (raw: string, environments: string[] = [], olderRaw?: string) =>
      runInputImport({ format: 'postman', rawJson: raw, environments }, olderRaw),
    [runInputImport]
  )

  /** Acts on what `decideImport` found: imports, asks which format, explains an OpenAPI file, or shows a refusal. */
  const applyDecision = useCallback(
    (decision: ImportDecision) => {
      if (decision.kind === 'refused') {
        setLandingLoading(false)
        notify({ variant: 'error', title: decision.title, description: decision.message })
        return
      }
      if (decision.kind === 'choose') {
        setLandingLoading(false)
        setFormatChoice(decision.options)
        return
      }
      if (decision.kind === 'openapi') {
        setLandingLoading(false)
        setContractFile({ name: decision.name, text: decision.text })
        if (parsedRef.current) {
          setContractOpen(true)
          return
        }
        contractPendingRef.current = true
        setContractPending(true)
        notify({
          title: 'This is an API description',
          description: `${decision.name} is an OpenAPI description, which is compared with a collection rather than analyzed on its own. Open a Postman export or a Bruno collection folder, and it is compared with that collection.`,
        })
        return
      }
      const notes = decision.notes.filter((note) => !note.startsWith(COMPARE_NOTE_PREFIX))
      if (decision.olderRaw !== undefined) {
        notify({ title: 'Comparing two collections', description: 'The first file is the older version, the second one is opened.' })
      }
      if (notes.length > 0) {
        notify({
          title: 'About this import',
          description: `${notes[0]}${notes.length > 1 ? ` (+${notes.length - 1} more)` : ''}`,
        })
      }
      if (decision.input.format === 'postman' && decision.olderRaw !== undefined) {
        runImport(decision.input.rawJson, decision.input.environments, decision.olderRaw)
        return
      }
      runInputImport(decision.input)
    },
    [notify, runImport, runInputImport]
  )

  const decide = useCallback(
    (files: BrowserFile[], readError: { title: string; description: string }) => {
      clearSampleMarker()
      setLandingLoading(true)
      // Cancel during reading increments the counter; the decision that arrives afterwards is dropped.
      const token = importCounter.current
      decideImport(files, loggingMode)
        .then((decision) => {
          if (token === importCounter.current) applyDecision(decision)
        })
        .catch((e) => {
          console.error(e)
          if (token !== importCounter.current) return
          setLandingLoading(false)
          notify({ variant: 'error', ...readError })
        })
    },
    [loggingMode, applyDecision, notify]
  )

  const handleChooseFormat = useCallback(
    (input: LoadedInput) => {
      setFormatChoice(null)
      runInputImport(input)
    },
    [runInputImport]
  )

  const handleCancelAnalysis = useCallback(() => {
    analysisSeq.current += 1
    importCounter.current += 1
    importController.current?.abort()
    setLandingLoading(false)
    setAnalysisStage(null)
    notify({ title: 'Analysis cancelled', description: 'Nothing was imported. You can choose another file.' })
  }, [notify])

  const handleFiles = useCallback(
    (files: File[]) => {
      if (importBlockedByConsent()) return
      for (const file of files) {
        const refusal = checkInputBytes(file.size, 'collection', file.name)
        if (refusal) {
          notify({
            variant: 'error',
            title: refusal.code === 'INPUT_EMPTY' ? 'File is empty' : 'File is too large',
            description: describeAnalysisError(refusal),
          })
          return
        }
      }
      decide(toBrowserFiles(files), { title: 'Could not read the file', description: 'The browser was unable to read this file.' })
    },
    [importBlockedByConsent, notify, decide]
  )

  const handleFolder = useCallback(
    (files: BrowserFile[]) => {
      if (importBlockedByConsent()) return
      decide(files, { title: 'Could not read the folder', description: 'The browser was unable to read the files in this folder.' })
    },
    [importBlockedByConsent, decide]
  )

  const handleJsonText = useCallback(
    (raw: string) => {
      if (importBlockedByConsent()) return
      const refusal = checkInputText(raw, 'collection')
      if (refusal) {
        notify({ variant: 'error', title: 'Pasted JSON was refused', description: describeAnalysisError(refusal) })
        return
      }
      runImport(raw)
    },
    [importBlockedByConsent, notify, runImport]
  )

  const handleAnalyzeAnother = useCallback(() => {
    clearSampleMarker()
    analysisSeq.current += 1
    viewGeneration.current += 1
    importController.current?.abort()
    // Nothing about the closed collection stays in the workers or in the main thread copies.
    disposeAnalysis()
    chooseEnvironment(undefined)
    clearCollectionSession()
    setSessionExpiresAt(null)
    setParsed(null)
    setFindings([])
    setSuppressed([])
    setLoadedInput(null)
    setAdapter(postmanAdapter.info)
    setSourceLocations(undefined)
    setFormatChoice(null)
    setContractFile(null)
    setContractOpen(false)
    setContractPending(false)
    setRawJson(null)
    setOriginalRawJson(null)
    setEnvironmentTexts([])
    setCurrentLibraryId(null)
    setReferenceRaw(null)
    setSearch('')
    setSearchOpen(false)
    setLandingLoading(false)
    goTo({ page: 'overview' }, true)
  }, [goTo, chooseEnvironment])

  const handleLoadFromLibrary = useCallback(
    async (id: string) => {
      setLandingLoading(true)
      try {
        const record = await getSavedCollection(id)
        if (!record) {
          notify({ variant: 'error', title: 'Saved collection not found', description: 'It may have been removed by a teammate.' })
          await refreshSavedCollections()
          return
        }
        await applyCollectionJson(record.rawJson, record.id)
      } catch (e) {
        console.error(e)
        notify({ variant: 'error', title: 'Failed to open saved collection', description: e instanceof Error ? e.message : undefined })
      } finally {
        setLandingLoading(false)
      }
    },
    [applyCollectionJson, refreshSavedCollections, notify]
  )

  // A collection chosen in the project library opens as soon as the analyzer is ready.
  useEffect(() => {
    const requested = takeRequestedOpen()
    if (requested) void handleLoadFromLibrary(requested)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const handleCompareWithLibrary = useCallback(
    async (id: string) => {
      try {
        const record = await getSavedCollection(id)
        if (!record) {
          notify({ variant: 'error', title: 'Saved collection not found', description: 'It may have been removed by a teammate.' })
          await refreshSavedCollections()
          return
        }
        setReferenceRaw(record.rawJson)
        setActive('compare')
      } catch (e) {
        console.error(e)
        notify({ variant: 'error', title: 'Failed to open saved collection', description: e instanceof Error ? e.message : undefined })
      }
    },
    [notify, refreshSavedCollections, setActive]
  )

  const handleChooseReferenceFile = useCallback(
    async (file: File) => {
      const sizeRefusal = checkInputBytes(file.size, 'collection', file.name)
      if (sizeRefusal) {
        notify({
          variant: 'error',
          title: sizeRefusal.code === 'INPUT_EMPTY' ? 'File is empty' : 'File is too large',
          description: describeAnalysisError(sizeRefusal),
        })
        return
      }
      try {
        const text = await file.text()
        const refusal = checkInputText(text, 'collection', file.name)
        if (refusal) {
          notify({ variant: 'error', title: 'File was refused', description: describeAnalysisError(refusal) })
          return
        }
        const json = JSON.parse(text) as unknown
        if (!isCollectionJson(json)) {
          notify({ variant: 'error', title: 'Not a Postman collection', description: `${file.name} needs an item array.` })
          return
        }
        setReferenceRaw(text)
      } catch {
        notify({ variant: 'error', title: 'Could not read the file', description: `${file.name} is not valid JSON.` })
      }
    },
    [notify]
  )

  const handleSaveCurrentToLibrary = useCallback(async () => {
    if (!rawJson || !parsed || !canSaveToAppStorage(loggingMode, storageMode, uploadConsent)) return
    setSavingToLibrary(true)
    try {
      const meta = await saveToLibrary(rawJson, parsed.name, parsed.requests.length)
      setCurrentLibraryId(meta.id)
      await refreshSavedCollections()
      notify({
        variant: 'success',
        title: meta.deduplicated ? 'Already in the team library' : 'Saved to the team library',
        description: meta.redactedCount ? `The server removed ${meta.redactedCount} credential(s) before storing it.` : undefined,
      })
    } catch (e) {
      console.error(e)
      notify({ variant: 'error', title: 'Failed to save collection', description: e instanceof Error ? e.message : undefined })
    } finally {
      setSavingToLibrary(false)
    }
  }, [parsed, rawJson, loggingMode, storageMode, uploadConsent, refreshSavedCollections, notify])

  const handleSearchSelect = useCallback(
    (request: ParsedRequest) => {
      setSearch('')
      goTo({ page: 'requests', requestId: request.id })
    },
    [goTo]
  )

  /** Raw texts before each applied repair, newest last, so a repair can be undone before it is saved. */
  const repairUndoRef = useRef<string[]>([])
  const [repairUndoCount, setRepairUndoCount] = useState(0)
  const undoingRef = useRef(false)

  const handleApplyRepairedCollection = useCallback(
    async (raw: string) => {
      const seq = ++analysisSeq.current
      viewGeneration.current += 1
      const environments = environmentTextsRef.current
      // The environment the user selected stays selected after a repair, including one whose audit has not returned yet.
      const analysis = await analyzeCollectionText(raw, auditOptionsRef.current, {
        environments,
        activeEnvironment: selectedEnvironmentRef.current ?? parsedRef.current?.activeEnvironment,
      })
      const p = analysis.parsed
      const f = analysis.findings
      const s = analysis.suppressed
      if (seq === analysisSeq.current) {
        setParsed(p)
        setFindings(f)
        setSuppressed(s)
        // Only a repair that was analyzed successfully is recorded, so a failed apply leaves the history and the preview as they were.
        if (!undoingRef.current && rawJsonRef.current && rawJsonRef.current !== raw) repairUndoRef.current.push(rawJsonRef.current)
        setRepairUndoCount(repairUndoRef.current.length)
        setLoadedInput({ format: 'postman', rawJson: raw, environments })
        setRawJson(raw)
        setCurrentLibraryId(null)
        goTo({ page: 'repair' }, true)
        setSearch('')

        if (shouldPersistSession(loggingMode, storageMode, keepSessionRef.current)) {
          setSessionExpiresAt(saveCollectionSession(raw, p.name, environments, p.activeEnvironment))
        }
      }

      return {
        findings: f,
        score: calculateScore(p, f),
      }
    },
    [loggingMode, storageMode, goTo]
  )

  const handleUndoRepair = useCallback(async () => {
    const previous = repairUndoRef.current[repairUndoRef.current.length - 1]
    if (previous === undefined) return
    undoingRef.current = true
    try {
      await handleApplyRepairedCollection(previous)
      repairUndoRef.current.pop()
      setRepairUndoCount(repairUndoRef.current.length)
    } finally {
      undoingRef.current = false
    }
  }, [handleApplyRepairedCollection])

  const handleResetRepairs = useCallback(async () => {
    if (!originalRawJson) return
    await handleApplyRepairedCollection(originalRawJson)
  }, [handleApplyRepairedCollection, originalRawJson])

  const score = useMemo(() => (parsed ? calculateScore(parsed, findings) : null), [parsed, findings])

  const repairAutoFixCount = useMemo(() => {
    if (!rawJson || !parsed) return 0
    try {
      return createRepairPlan(JSON.parse(rawJson) as unknown, parsed, findings).autoFixCount
    } catch {
      return 0
    }
  }, [rawJson, parsed, findings])

  const handleExport = useCallback(
    (format: ExportFormat) => {
      if (!parsed || !score) return
      // Reports read the results, so they work for every format; the sanitized copies rewrite a Postman file.
      const input = loadedInputRef.current
      const bruno = input?.format === 'bruno' ? input : null
      if (!bruno && !rawJson) return
      if (bruno && (format === 'sanitized' || format === 'sanitized-pii' || format === 'sanitized-environments')) {
        notify({ title: 'Not exported', description: POSTMAN_ONLY })
        return
      }
      try {
        if (format === 'sanitized' || format === 'sanitized-pii') {
          const scrubPii = format === 'sanitized-pii'
          const { json, redactedCount } = redactCollection(JSON.parse(rawJson as string) as unknown, { scrubPii })
          downloadTextFile(`${safeFileStem(parsed.name)}-sanitized.postman_collection.json`, JSON.stringify(json, null, 2))
          notify({
            variant: 'success',
            title: 'Sanitized copy downloaded',
            description: redactedCount
              ? `${redactedCount} value(s) were replaced${scrubPii ? ' (credentials and personal data)' : ' with {{variables}}'}. Review before sharing.`
              : `No ${scrubPii ? 'credentials or personal data were' : 'credentials were'} detected; the copy matches the original.`,
          })
          return
        }
        if (format === 'sanitized-environments') {
          let total = 0
          environmentTexts.forEach((text, index) => {
            const source = JSON.parse(text) as unknown
            const { json, redactedCount } = redactEnvironment(source)
            total += redactedCount
            const { name, kind } = parseEnvironment(source)
            downloadTextFile(
              `${safeFileStem(name || `environment-${index + 1}`)}-sanitized.postman_${kind}.json`,
              JSON.stringify(json, null, 2)
            )
          })
          notify({
            variant: 'success',
            title: 'Sanitized environments downloaded',
            description: total
              ? `${total} secret value(s) were emptied. Names and keys are unchanged.`
              : 'No secret values were detected; the copies match the originals.',
          })
          return
        }
        const reportFormat: ReportFormat = format
        const privacy: ReportPrivacy = { profile: externalProfile ? 'external' : 'internal', internalIdentifiers }
        const sourceText = bruno ? brunoSourceText(bruno.files) : (rawJson as string)
        const provenance = buildProvenance({
          appVersion,
          parsed,
          audit: auditOptionsRef.current,
          weights: getActiveScoreWeights(),
          packs: [...resolveEnabledPacks(auditOptionsRef.current.rulePacks, detectIdentitySignals(parsed))],
          sourceText,
          activeFindings: findings.length,
          suppressedCount: suppressed.reduce((total, finding) => total + finding.suppressions.length, 0),
          policyMode: resolvedPolicy.mode,
          origin: 'browser',
          environmentTexts,
          requestedEnvironment:
            selectedEnvironmentRef.current !== undefined ? parsed.environments?.[selectedEnvironmentRef.current]?.name : undefined,
        })
        let context: ReportContext
        if (bruno) {
          // A Bruno result has no JSON pointers; SARIF points at the .bru file and line of each occurrence instead. File
          // paths name folders and requests, so a report shared outside the organization leaves them out.
          context = {
            parsed,
            findings,
            suppressed,
            score,
            appVersion,
            sourceName: 'bruno.json',
            ...(externalProfile ? {} : { sourceLocations: brunoReportLocations(bruno.files, parsed, [...findings, ...suppressed]) }),
            privacy,
            provenance,
          }
        } else {
          const source = JSON.parse(sourceText) as unknown
          context = {
            parsed,
            findings: attachEvidencePointers(source, parsed, findings),
            suppressed: attachEvidencePointers(source, parsed, suppressed),
            score,
            appVersion,
            sourceText,
            privacy,
            provenance,
          }
        }
        const content = buildReport(reportFormat, context)
        downloadTextFile(reportFileName(externalProfile ? 'collection' : parsed.name, reportFormat), content, reportMimeType(reportFormat))
      } catch (e) {
        console.error(e)
        notify({ variant: 'error', title: 'Export failed', description: e instanceof Error ? e.message : undefined })
      }
    },
    [
      parsed,
      score,
      rawJson,
      findings,
      suppressed,
      appVersion,
      environmentTexts,
      externalProfile,
      internalIdentifiers,
      notify,
      resolvedPolicy.mode,
    ]
  )

  const handleSelectEnvironment = useCallback(
    (index: number) => {
      const current = parsedRef.current
      // Compare with the choice, not with what is displayed: switching A, B, A quickly must end on A.
      const chosen = selectedEnvironmentRef.current ?? current?.activeEnvironment
      if (!current || current.environments?.[index]?.kind !== 'environment' || chosen === index) return
      chooseEnvironment(index)
      refreshView(
        () => {
          const raw = rawJsonRef.current
          if (raw && shouldPersistSession(loggingMode, storageMode, keepSessionRef.current))
            setSessionExpiresAt(saveCollectionSession(raw, parsedRef.current?.name ?? '', environmentTextsRef.current, index))
        },
        (e) => {
          console.error(e)
          notify({ variant: 'error', title: 'Could not switch environment', description: describeAnalysisError(e) })
        }
      )
    },
    [chooseEnvironment, refreshView, loggingMode, storageMode, notify]
  )

  const environmentOptions = useMemo<EnvironmentOption[]>(
    () =>
      (parsed?.environments ?? [])
        .map((environment, index) => ({ index, name: environment.name, kind: environment.kind }))
        .filter((environment) => environment.kind === 'environment')
        .map(({ index, name }) => ({ index, name })),
    [parsed]
  )

  const handleSaveRules = useCallback(
    (options: AuditOptions) => {
      saveAuditPreferences(options)
      setUserAuditPrefs(options)
      notify({ variant: 'success', title: 'Audit rules updated', description: 'Findings and score were recalculated.' })
    },
    [notify]
  )

  const handleResetRules = useCallback(() => {
    clearAuditPreferences()
    setUserAuditPrefs(null)
    notify({ title: 'Audit rules reset', description: 'Using the deployment defaults.' })
  }, [notify])

  const teamLibraryVisible = shouldShowTeamLibrary(loggingMode)
  const canSave = canSaveToAppStorage(loggingMode, storageMode, uploadConsent)

  if (!parsed || !score) {
    return (
      <>
        <DropZone
          onFiles={handleFiles}
          onFolder={handleFolder}
          onJsonText={handleJsonText}
          loading={landingLoading || restoringSession}
          analysisStage={landingLoading ? analysisStage : null}
          onCancelAnalysis={landingLoading ? handleCancelAnalysis : undefined}
          loggingMode={loggingMode}
          storageMode={storageMode}
          onStorageModeChange={handleStorageModeChange}
          uploadConsent={uploadConsent}
          onUploadConsentChange={handleUploadConsentChange}
          serverRedactsSecrets={libraryRedactSecrets}
          serverEncrypts={libraryEncrypted}
          retentionDays={libraryRetentionDays}
          consentStale={consentState === 'stale'}
          keepSession={keepSession}
          onKeepSessionChange={handleKeepSessionChange}
          savedCollections={teamLibraryVisible ? savedCollections : []}
          onOpenLibrary={teamLibraryVisible ? () => setLibraryOpen(true) : undefined}
          onLoadSaved={teamLibraryVisible ? (id) => void handleLoadFromLibrary(id) : undefined}
          samplesPath={samplesPath}
        />
        <FormatChoiceDialog options={formatChoice} onChoose={handleChooseFormat} onCancel={() => setFormatChoice(null)} />
        {teamLibraryVisible && (
          <CollectionLibraryModal
            open={libraryOpen}
            onOpenChange={setLibraryOpen}
            onLoad={(id) => void handleLoadFromLibrary(id)}
            onLibraryChange={() => void refreshSavedCollections()}
            allowDelete={libraryAllowDelete}
            encrypted={libraryEncrypted}
          />
        )}
      </>
    )
  }

  const securityFindings = findings.filter((finding) => finding.category !== 'hygiene')
  const hygieneFindings = findings.filter((finding) => finding.category === 'hygiene')
  const isSavedToLibrary = currentLibraryId != null
  const identityCount = findings.filter((finding) => finding.category === 'identity').length
  const coverage = buildCoverage({
    requests: parsed.requests.length,
    audit: auditOptions,
    packs: [...resolveEnabledPacks(auditOptions.rulePacks, detectIdentitySignals(parsed))],
    active: findings.length,
    suppressed: suppressed.reduce((total, finding) => total + finding.suppressions.length, 0),
    limits: analysisLimits(parsed),
    adapterGaps: adapterGaps(adapter),
  })
  const showIdentity = !isEmptyProfile(parsed.identity) || (auditOptions.rulePacks?.enabled?.length ?? 0) > 0
  /** Compare, the sanitized copies, Save to library and repair undo work on a Postman file; other formats show POSTMAN_ONLY. */
  const postmanOnlyUnavailable = loadedInput !== null && loadedInput.format !== 'postman'

  return (
    <>
      <DashboardShell
        issueCount={securityFindings.length}
        hygieneCount={hygieneFindings.length}
        repairCount={repairAutoFixCount}
        showIdentity={showIdentity}
        identityCount={identityCount}
        active={active}
        onNav={setActive}
        search={search}
        onOpenSearch={() => setSearchOpen(true)}
        onAnalyzeAnother={handleAnalyzeAnother}
        externalProfile={externalProfile}
        onExternalProfileChange={setExternalProfile}
        sessionExpiresAt={sessionExpiresAt}
        onForget={handleAnalyzeAnother}
        onSaveToLibrary={canSave ? () => void handleSaveCurrentToLibrary() : undefined}
        isSavedToLibrary={teamLibraryVisible && isSavedToLibrary}
        savingToLibrary={savingToLibrary}
        historyEnabled={teamLibraryVisible}
        showGitHubLink={showGitHubLink}
        showFeedbackLink={showFeedbackLink}
        feedbackUrl={feedbackUrl}
        onExport={handleExport}
        onOpenRules={() => setRulesOpen(true)}
        customRulesActive={userAuditPrefs !== null && isCustomized(auditOptions)}
        policyPreview={resolvedPolicy.mode === 'preview'}
        environments={environmentOptions}
        activeEnvironment={selectedEnvironment ?? parsed.activeEnvironment}
        onEnvironmentChange={handleSelectEnvironment}
        hasEnvironmentFiles={environmentTexts.length > 0}
        hasIdentity={showIdentity}
        postmanOnlyUnavailable={postmanOnlyUnavailable}
      >
        <Suspense fallback={<PageFallback />}>
          {active === 'overview' && (
            <OverviewPage
              parsed={parsed}
              findings={findings}
              coverage={coverage}
              adapter={adapter}
              onCompareWithContract={() => setContractOpen(true)}
            />
          )}
          {active === 'requests' && (
            <RequestsPage
              parsed={parsed}
              findings={findings}
              search={search}
              selectedId={location.requestId ?? null}
              onSelectId={(id) => goTo({ page: 'requests', requestId: id ?? undefined })}
            />
          )}
          {active === 'security' && (
            <SecurityPage
              parsed={parsed}
              findings={securityFindings}
              suppressed={suppressed}
              score={score}
              search={search}
              location={location}
              onLocationChange={goTo}
              sourceLocations={sourceLocations}
            />
          )}
          {active === 'hygiene' && (
            <HygienePage
              parsed={parsed}
              findings={hygieneFindings}
              search={search}
              location={location}
              onLocationChange={goTo}
              sourceLocations={sourceLocations}
            />
          )}
          {active === 'repair' && loadedInput?.format === 'bruno' && (
            <BrunoRepairPanel files={loadedInput.files} parsed={parsed} findings={findings} />
          )}
          {active === 'repair' && loadedInput?.format !== 'bruno' && rawJson && (
            <RepairPage
              parsed={parsed}
              findings={findings}
              score={score}
              rawJson={rawJson}
              originalRawJson={originalRawJson || rawJson}
              onApplyRepairedCollection={handleApplyRepairedCollection}
              onResetRepairs={handleResetRepairs}
              onUndoRepair={repairUndoCount > 0 ? handleUndoRepair : undefined}
              auditOptions={auditOptions}
            />
          )}
          {active === 'score' && <ScorePage score={score} findings={findings} />}
          {active === 'identity' && <IdentityPage parsed={parsed} findings={findings} onLocationChange={goTo} />}
          {active === 'compare' && (
            <ComparePage
              current={{ parsed, findings, score }}
              reference={reference && reference.options === auditOptions ? reference : null}
              loading={referenceLoading || (reference !== null && reference.options !== auditOptions)}
              library={teamLibraryVisible ? savedCollections : []}
              currentLibraryId={currentLibraryId}
              onChooseFile={(file) => void handleChooseReferenceFile(file)}
              onChooseLibrary={(id) => void handleCompareWithLibrary(id)}
              onClear={() => setReferenceRaw(null)}
              unavailableReason={postmanOnlyUnavailable ? POSTMAN_ONLY : undefined}
            />
          )}
        </Suspense>
      </DashboardShell>

      <RequestSearchModal
        open={searchOpen}
        requests={parsed.requests}
        initialQuery={search}
        onOpenChange={setSearchOpen}
        onSelect={handleSearchSelect}
      />

      <RuleSettingsDialog
        open={rulesOpen}
        onOpenChange={setRulesOpen}
        value={auditOptions}
        defaults={auditPolicy}
        usingDefaults={userAuditPrefs === null}
        onSave={handleSaveRules}
        onReset={handleResetRules}
      />

      {(contractOpen || contractFile !== null) && (
        <Suspense fallback={null}>
          <ContractPanel open={contractOpen} onOpenChange={setContractOpen} parsed={parsed} file={contractFile} onFile={setContractFile} />
        </Suspense>
      )}

      {teamLibraryVisible && (
        <CollectionLibraryModal
          open={libraryOpen}
          activeCollectionId={currentLibraryId}
          onOpenChange={setLibraryOpen}
          onLoad={(id) => void handleLoadFromLibrary(id)}
          onLibraryChange={() => void refreshSavedCollections()}
          allowDelete={libraryAllowDelete}
          encrypted={libraryEncrypted}
          onCompare={postmanOnlyUnavailable ? undefined : (id) => void handleCompareWithLibrary(id)}
        />
      )}
    </>
  )
}
