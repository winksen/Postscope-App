import { useCallback, useState } from 'react'
import { Link } from 'react-router-dom'
import { AnimatePresence, motion } from 'framer-motion'
import {
  ArrowRight,
  ClipboardText,
  CloudArrowUp,
  Clock,
  EyeSlash,
  FileCode,
  FolderOpen,
  ClockCounterClockwise,
  ShieldCheck,
  Warning,
  UploadSimple,
} from '@phosphor-icons/react'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { Checkbox } from '@/components/ui/checkbox'
import { Label } from '@/components/ui/label'
import { formatSavedAt, type SavedCollectionMeta } from '@/lib/collectionLibrary'
import { MarketingBackground, MarketingHeader } from '@/components/marketing/marketing-shell'
import {
  canChoosePrivacyMode,
  getPrivacyModeDescription,
  isPublicDeployment,
  isTeamLoggingRequired,
  requiresUploadConsent,
  type LoggingMode,
} from '@/lib/deploymentConfig'
import type { StorageMode } from '@/lib/storagePreferences'
import { describeDataHandling } from '@/lib/dataHandling'
import type { AnalysisStage } from '@/lib/analyzeCollection'
import type { BrowserFile } from '@/lib/bruno/browserReader'
import { dropHasFolder, entriesToBrowserFiles, toBrowserFiles } from '@/lib/folderEntries'

const STAGE_LABEL: Record<AnalysisStage, string> = {
  parse: 'Reading the collection...',
  audit: 'Checking requests against the rules...',
  score: 'Calculating the score...',
}

/** `webkitdirectory` makes a file input pick a whole folder; React does not know the attribute, so it is passed as is. */
const FOLDER_INPUT_ATTRIBUTES = { webkitdirectory: '', directory: '' } as Record<string, string>

const fadeTransition = { duration: 0.3, ease: [0.22, 1, 0.36, 1] as const }

interface DropZoneProps {
  /** One collection (or two, older first, to compare them) plus any number of Postman environment or globals files. */
  onFiles: (files: File[]) => void
  /** The files of a chosen or dropped folder, with paths relative to it. */
  onFolder: (files: BrowserFile[]) => void
  onJsonText: (rawJson: string) => void
  loading?: boolean
  /** The stage the running analysis has reached. */
  analysisStage?: AnalysisStage | null
  /** Stops the running analysis. */
  onCancelAnalysis?: () => void
  loggingMode: LoggingMode
  storageMode: StorageMode
  onStorageModeChange: (mode: StorageMode) => void
  uploadConsent: boolean
  onUploadConsentChange: (accepted: boolean) => void
  /** The server removes credentials before storing a collection. */
  serverRedactsSecrets?: boolean
  /** The server encrypts stored collections at rest. */
  serverEncrypts?: boolean
  /** Stored collections are deleted after this many days (0 keeps them until removed). */
  retentionDays?: number
  /** The person accepted uploads before, but the origin or the upload policy changed since. */
  consentStale?: boolean
  /** Keep a copy for refresh in this tab (off by default). */
  keepSession?: boolean
  onKeepSessionChange?: (enabled: boolean) => void
  savedCollections?: SavedCollectionMeta[]
  onOpenLibrary?: () => void
  onLoadSaved?: (id: string) => void
  samplesPath?: string
}

export function DropZone({
  onFiles,
  onFolder,
  onJsonText,
  loading = false,
  analysisStage = null,
  onCancelAnalysis,
  loggingMode,
  storageMode,
  onStorageModeChange,
  uploadConsent,
  onUploadConsentChange,
  serverRedactsSecrets = false,
  serverEncrypts = false,
  retentionDays = 0,
  consentStale = false,
  keepSession = false,
  onKeepSessionChange,
  savedCollections = [],
  onOpenLibrary,
  onLoadSaved,
  samplesPath = '/samples',
}: DropZoneProps) {
  const [drag, setDrag] = useState(false)
  const [mode, setMode] = useState<'file' | 'paste'>('file')
  const [pasteText, setPasteText] = useState('')
  const [entryError, setEntryError] = useState<string | null>(null)

  const validatePastedCollection = useCallback((raw: string): string | null => {
    if (!raw.trim()) return 'Paste a Postman collection JSON before importing.'

    try {
      const json = JSON.parse(raw) as { info?: unknown; item?: unknown }
      if (!json || typeof json !== 'object' || !Array.isArray(json.item)) {
        return 'This JSON does not look like a Postman collection. It must include an item array.'
      }
      if (!json.info || typeof json.info !== 'object') {
        return 'This JSON is missing the Postman collection info block.'
      }
      return null
    } catch {
      return 'The pasted content is not valid JSON.'
    }
  }, [])

  const isAcceptedFile = (file: File) => /\.(json|ya?ml)$/i.test(file.name)

  const acceptFiles = useCallback(
    (files: File[]) => {
      if (!files.length) return
      if (files.every(isAcceptedFile)) {
        setEntryError(null)
        onFiles(files)
      } else {
        setEntryError(
          'Choose .json or .yaml files: a Postman collection and, optionally, environment or globals exports. For a Bruno collection, choose its folder.'
        )
      }
    },
    [onFiles]
  )

  const acceptFolder = useCallback(
    (files: BrowserFile[]) => {
      if (!files.length) {
        setEntryError('The folder is empty.')
        return
      }
      setEntryError(null)
      onFolder(files)
    },
    [onFolder]
  )

  const handleDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault()
      setDrag(false)
      if (e.dataTransfer.items && dropHasFolder(e.dataTransfer.items)) {
        entriesToBrowserFiles(e.dataTransfer.items)
          .then(acceptFolder)
          .catch((error: unknown) => {
            console.error(error)
            setEntryError('The browser was unable to read this folder.')
          })
        return
      }
      acceptFiles(Array.from(e.dataTransfer.files))
    },
    [acceptFiles, acceptFolder]
  )

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault()
    setDrag(true)
  }, [])

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault()
    setDrag(false)
  }, [])

  const handleFileInput = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      acceptFiles(Array.from(e.target.files ?? []))
      e.target.value = ''
    },
    [acceptFiles]
  )

  const handleFolderInput = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const list = e.target.files
      if (list && list.length > 0) acceptFolder(toBrowserFiles(list))
      e.target.value = ''
    },
    [acceptFolder]
  )

  const handlePasteImport = useCallback(() => {
    const error = validatePastedCollection(pasteText)
    if (error) {
      setEntryError(error)
      return
    }
    setEntryError(null)
    onJsonText(pasteText.trim())
  }, [onJsonText, pasteText, validatePastedCollection])

  const importBlocked = canChoosePrivacyMode(loggingMode) && requiresUploadConsent(loggingMode, storageMode) && !uploadConsent

  const privacyDescription = getPrivacyModeDescription(loggingMode, storageMode)
  const dataHandling = describeDataHandling(loggingMode, storageMode, { serverRedactsSecrets, serverEncrypts, retentionDays, keepSession })
  // Where a Postman collection is uploaded, a Bruno folder is not: say so on its own line.
  const brunoRows = dataHandling.uploadsCollection
    ? describeDataHandling(loggingMode, storageMode, { keepSession, format: 'bruno' }).rows
    : []
  const brunoCollection = brunoRows.find((row) => row.id === 'collection')?.value
  // The refresh row above speaks of environment files, which a Bruno copy never keeps.
  const brunoRefresh = brunoRows.find((row) => row.id === 'refresh')?.value
  const remainingSavedCount = Math.max(savedCollections.length - 5, 0)

  return (
    <div className="relative min-h-screen overflow-hidden bg-background">
      <MarketingBackground />

      <MarketingHeader />

      <main className="relative flex min-h-screen flex-col items-center justify-center px-6 pb-20 pt-24">
        <p role="status" aria-live="polite" className="sr-only">
          {loading ? 'Analyzing the collection...' : ''}
        </p>
        <div className="mb-6 w-full max-w-3xl animate-fade-in">
          <p className="mb-3 text-center text-sm font-medium text-foreground">
            {canChoosePrivacyMode(loggingMode) ? 'Privacy mode' : 'Deployment mode'}
          </p>

          {canChoosePrivacyMode(loggingMode) ? (
            <div className="flex gap-2 rounded-full bg-card p-1 shadow-[0_8px_24px_hsl(var(--background)/0.3)] dark:bg-muted/50 dark:shadow-none">
              <button
                type="button"
                onClick={() => onStorageModeChange('incognito')}
                className={cn(
                  'flex flex-1 items-center justify-center gap-2 rounded-full px-4 py-2.5 text-sm font-medium transition-all duration-300',
                  storageMode === 'incognito'
                    ? 'bg-secondary text-secondary-foreground shadow-xs dark:shadow-none'
                    : 'text-muted-foreground hover:text-foreground'
                )}
              >
                <EyeSlash className="h-4 w-4" weight="fill" />
                Incognito
              </button>
              <button
                type="button"
                onClick={() => onStorageModeChange('history')}
                className={cn(
                  'flex flex-1 items-center justify-center gap-2 rounded-full px-4 py-2.5 text-sm font-medium transition-all duration-300',
                  storageMode === 'history'
                    ? 'bg-secondary text-secondary-foreground shadow-xs dark:shadow-none'
                    : 'text-muted-foreground hover:text-foreground'
                )}
              >
                <ClockCounterClockwise className="h-4 w-4" weight="fill" />
                Save to history
              </button>
            </div>
          ) : (
            <div className="flex items-center justify-center gap-2 rounded-full bg-muted/50 px-4 py-2.5 text-sm font-medium text-secondary-foreground">
              {isTeamLoggingRequired(loggingMode) ? (
                <>
                  <CloudArrowUp className="h-4 w-4" weight="fill" />
                  Team logging enabled
                </>
              ) : (
                <>
                  <ShieldCheck className="h-4 w-4" weight="fill" />
                  Public mode: incognito only
                </>
              )}
            </div>
          )}

          <div className="relative mt-2.5 min-h-10">
            <AnimatePresence mode="wait">
              <motion.p
                key={`${loggingMode}-${storageMode}`}
                initial={{ opacity: 0, y: 6 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -6 }}
                transition={fadeTransition}
                className="text-center text-xs text-muted-foreground"
              >
                {privacyDescription}
              </motion.p>
            </AnimatePresence>
          </div>

          <dl
            data-testid="data-handling"
            data-uploads={dataHandling.uploadsCollection ? 'true' : 'false'}
            data-session={dataHandling.keepsSessionCopy ? 'true' : 'false'}
            aria-label="What happens to your data"
            className="mt-3 grid gap-x-4 gap-y-1.5 rounded-xl bg-muted/30 px-4 py-3 text-xs sm:grid-cols-[8.5rem_1fr]"
          >
            {dataHandling.rows.map((row) => (
              <div key={row.id} className="contents">
                <dt className="font-medium text-foreground">{row.label}</dt>
                <dd className="text-muted-foreground" data-row={row.id}>
                  {row.value}
                </dd>
                {row.id === 'refresh' && brunoRefresh && (
                  <>
                    <dt className="font-medium text-foreground">Bruno after a refresh</dt>
                    <dd className="text-muted-foreground" data-row="bruno-refresh">
                      {brunoRefresh}
                    </dd>
                  </>
                )}
                {row.id === 'collection' && brunoCollection && (
                  <>
                    <dt className="font-medium text-foreground">Bruno folder</dt>
                    <dd className="text-muted-foreground" data-row="bruno">
                      {brunoCollection}
                    </dd>
                  </>
                )}
              </div>
            ))}
          </dl>

          {dataHandling.canKeepSession && onKeepSessionChange && (
            <div className="mt-2.5 flex items-center gap-2.5 px-4">
              <Checkbox id="keep-session" checked={keepSession} onCheckedChange={(checked) => onKeepSessionChange(checked === true)} />
              <Label htmlFor="keep-session" className="cursor-pointer text-xs font-normal leading-snug text-muted-foreground">
                Keep this collection for refresh (60 minutes, this tab only)
              </Label>
            </div>
          )}

          <AnimatePresence initial={false}>
            {isTeamLoggingRequired(loggingMode) && (
              <motion.div
                key="logging-on-notice"
                initial={{ opacity: 0, height: 0, marginTop: 0 }}
                animate={{ opacity: 1, height: 'auto', marginTop: 12 }}
                exit={{ opacity: 0, height: 0, marginTop: 0 }}
                transition={fadeTransition}
                className="overflow-hidden"
              >
                <div className="flex w-full items-center gap-4 rounded-xl bg-card px-4 py-3 shadow-[0_8px_22px_hsl(var(--background)/0.25)] dark:bg-muted/50 dark:shadow-none">
                  <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-muted/80">
                    <CloudArrowUp className="h-6 w-6 text-muted-foreground" weight="fill" />
                  </div>
                  <p className="text-xs leading-snug text-foreground">
                    <span className="font-medium">Operator policy.</span> This deployment saves every imported collection to the app storage
                    for your team (<code>LOGGING_MODE=on</code>). It is set by the operator, not by you, so there is nothing to accept here;
                    ask your operator about retention and access.
                  </p>
                </div>
              </motion.div>
            )}

            {requiresUploadConsent(loggingMode, storageMode) && (
              <motion.div
                key="upload-warning"
                initial={{ opacity: 0, height: 0, marginTop: 0 }}
                animate={{ opacity: 1, height: 'auto', marginTop: 12 }}
                exit={{ opacity: 0, height: 0, marginTop: 0 }}
                transition={fadeTransition}
                className="overflow-hidden"
              >
                <div className="flex w-full items-center gap-4 rounded-xl bg-card px-4 py-3 shadow-[0_8px_22px_hsl(var(--background)/0.25)] dark:bg-muted/50 dark:shadow-none">
                  <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-muted/80">
                    <Warning className="h-6 w-6 text-muted-foreground" weight="fill" />
                  </div>
                  <div className="min-w-0 flex-1 space-y-2">
                    <p className="text-xs leading-snug text-foreground">
                      <span className="font-medium">Upload warning.</span> Files are saved to this app&apos;s storage. Visible to your team,
                      including URLs, headers, and tokens.
                      {consentStale && (
                        <span data-testid="consent-stale" className="mt-1 block text-muted-foreground">
                          This server&apos;s storage policy or address changed since you last accepted, so please review it and accept
                          again.
                        </span>
                      )}
                    </p>
                    <div className="flex items-center gap-2.5">
                      <Checkbox
                        id="upload-consent"
                        checked={uploadConsent}
                        onCheckedChange={(checked) => onUploadConsentChange(checked === true)}
                      />
                      <Label htmlFor="upload-consent" className="cursor-pointer text-xs font-normal leading-snug text-muted-foreground">
                        I accept: my collection will be stored on the app and may be viewed by my team.
                      </Label>
                    </div>
                  </div>
                </div>
              </motion.div>
            )}

            {isPublicDeployment(loggingMode) && (
              <motion.div
                key="public-notice"
                initial={{ opacity: 0, height: 0, marginTop: 0 }}
                animate={{ opacity: 1, height: 'auto', marginTop: 12 }}
                exit={{ opacity: 0, height: 0, marginTop: 0 }}
                transition={fadeTransition}
                className="overflow-hidden"
              >
                <div className="flex w-full items-center gap-4 rounded-xl bg-card px-4 py-3 shadow-[0_8px_22px_hsl(var(--background)/0.25)] dark:bg-muted/50 dark:shadow-none">
                  <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-muted/80">
                    <ShieldCheck className="h-6 w-6 text-muted-foreground" weight="fill" />
                  </div>
                  <p className="text-xs leading-snug text-foreground">
                    <span className="font-medium">Nothing stored.</span> Incognito mode: your data is never written to the app&apos;s
                    storage.
                  </p>
                </div>
              </motion.div>
            )}
          </AnimatePresence>
        </div>

        {/* Main drop card */}
        <Card
          className={cn(
            'w-full max-w-3xl bg-card shadow-xs transition-all duration-300',
            'animate-fade-in-scale',
            drag ? 'bg-primary/3 shadow-lg' : 'hover:bg-card/95'
          )}
        >
          <CardHeader className="text-center">
            <div className="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-2xl bg-muted transition-transform duration-300">
              <FileCode className="h-7 w-7 text-primary" weight="fill" />
            </div>
            <CardTitle as="h1" className="text-2xl font-semibold">
              <span>Import a collection</span>
            </CardTitle>
            <CardDescription className="text-base">
              Drop a Postman export or a Bruno collection folder. It is analyzed in your browser; the summary above says whether a copy is
              stored. Add environment files too to resolve variables and check them for secrets, or drop two collections (older first) to
              compare them.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-6">
            <div className="relative mx-auto grid w-full max-w-md grid-cols-2 gap-1 rounded-full bg-muted/50 p-1">
              <motion.span
                className="absolute bottom-1 top-1 rounded-full bg-secondary shadow-xs"
                animate={{ left: mode === 'file' ? '0.25rem' : 'calc(50% + 0.125rem)' }}
                transition={fadeTransition}
                style={{ width: 'calc(50% - 0.375rem)' }}
                aria-hidden
              />
              <button
                type="button"
                className={cn(
                  'relative z-10 flex items-center justify-center gap-2 rounded-full px-4 py-2 text-sm font-medium transition-colors duration-200',
                  mode === 'file' ? 'text-secondary-foreground' : 'text-muted-foreground hover:text-foreground'
                )}
                onClick={() => {
                  setMode('file')
                  setEntryError(null)
                }}
              >
                <UploadSimple className="h-4 w-4" weight="fill" />
                Upload file
              </button>
              <button
                type="button"
                className={cn(
                  'relative z-10 flex items-center justify-center gap-2 rounded-full px-4 py-2 text-sm font-medium transition-colors duration-200',
                  mode === 'paste' ? 'text-secondary-foreground' : 'text-muted-foreground hover:text-foreground'
                )}
                onClick={() => {
                  setMode('paste')
                  setEntryError(null)
                }}
              >
                <ClipboardText className="h-4 w-4" weight="fill" />
                Paste JSON
              </button>
            </div>

            <AnimatePresence mode="wait" initial={false}>
              {mode === 'file' ? (
                <motion.div
                  key="upload-file"
                  initial={{ opacity: 0, y: 8 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -8 }}
                  transition={fadeTransition}
                  onDrop={importBlocked ? undefined : handleDrop}
                  onDragOver={importBlocked ? undefined : handleDragOver}
                  onDragLeave={importBlocked ? undefined : handleDragLeave}
                  className={cn(
                    'flex flex-col items-center justify-center gap-4 rounded-xl border border-border bg-muted/30 px-8 py-12 transition-all duration-300',
                    drag && !importBlocked && 'border-primary/20 bg-primary/6',
                    importBlocked && 'opacity-60'
                  )}
                >
                  {loading ? (
                    <div className="flex w-full flex-col gap-3">
                      <Skeleton className="mx-auto h-12 w-12 rounded-full" />
                      <Skeleton className="h-4 w-[75%] max-w-xs self-center" />
                      <Skeleton className="h-4 w-full max-w-sm self-center" />
                      {onCancelAnalysis && (
                        <div className="flex flex-col items-center gap-2" data-testid="analysis-progress">
                          <p className="text-sm text-muted-foreground" role="status">
                            {STAGE_LABEL[analysisStage ?? 'parse']}
                          </p>
                          <Button type="button" variant="secondary" size="sm" onClick={onCancelAnalysis}>
                            Cancel
                          </Button>
                        </div>
                      )}
                    </div>
                  ) : (
                    <>
                      <div
                        className={cn(
                          'flex h-16 w-16 items-center justify-center rounded-2xl bg-muted transition-all duration-300',
                          drag && 'animate-pulse-glow'
                        )}
                      >
                        <UploadSimple
                          className={cn('h-8 w-8 text-muted-foreground transition-all duration-300', drag && 'text-primary')}
                          weight="fill"
                        />
                      </div>
                      <p className="text-center text-sm text-muted-foreground">
                        {importBlocked ? (
                          <>Accept the upload warning above to import a collection.</>
                        ) : (
                          <>
                            <span className="font-medium text-foreground">Drag & drop</span> your collection and optional environment files,
                            or a Bruno collection folder, here
                          </>
                        )}
                      </p>
                      <div className="flex flex-wrap items-center justify-center gap-2">
                        <Button asChild variant="default" className="shadow-xs" disabled={importBlocked}>
                          <label className={cn('cursor-pointer', importBlocked && 'pointer-events-none opacity-50')}>
                            Browse files
                            <input
                              type="file"
                              accept=".json,.postman_collection.json,.postman_environment.json,.postman_globals.json,.yaml,.yml"
                              multiple
                              onChange={handleFileInput}
                              className="hidden"
                              disabled={importBlocked}
                            />
                          </label>
                        </Button>
                        <Button asChild variant="secondary" className="shadow-xs" disabled={importBlocked}>
                          <label className={cn('cursor-pointer', importBlocked && 'pointer-events-none opacity-50')}>
                            <FolderOpen className="mr-2 h-4 w-4" weight="fill" />
                            Choose folder
                            <input
                              type="file"
                              {...FOLDER_INPUT_ATTRIBUTES}
                              onChange={handleFolderInput}
                              className="hidden"
                              disabled={importBlocked}
                            />
                          </label>
                        </Button>
                      </div>
                    </>
                  )}
                </motion.div>
              ) : (
                <motion.div
                  key="paste-json"
                  initial={{ opacity: 0, y: 8 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -8 }}
                  transition={fadeTransition}
                  className={cn('space-y-3 rounded-xl bg-muted/30 p-4', importBlocked && 'opacity-60')}
                >
                  <div className="flex items-center justify-between gap-3">
                    <div>
                      <p className="text-sm font-medium text-foreground">Paste collection JSON</p>
                      <p className="mt-0.5 text-xs text-muted-foreground">
                        Paste the full Postman export. It is checked locally before import.
                      </p>
                    </div>
                    <ClipboardText className="h-5 w-5 shrink-0 text-muted-foreground" weight="fill" />
                  </div>
                  <textarea
                    value={pasteText}
                    onChange={(event) => {
                      setPasteText(event.target.value)
                      if (entryError) setEntryError(null)
                    }}
                    disabled={importBlocked || loading}
                    placeholder='{"info":{"name":"My collection"},"item":[...]}'
                    className="min-h-48 w-full resize-y rounded-xl border border-transparent bg-card px-3 py-3 text-sm text-foreground shadow-[0_8px_22px_hsl(var(--background)/0.2)] outline-hidden transition-[border-color,background-color] duration-200 placeholder:text-muted-foreground hover:border-ring focus:border-ring disabled:cursor-not-allowed disabled:opacity-60 dark:shadow-none"
                  />
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <p className="text-xs text-muted-foreground">Requires a valid Postman collection with `info` and `item`.</p>
                    <Button
                      type="button"
                      className="bg-foreground text-background hover:bg-foreground/90 hover:text-background"
                      disabled={importBlocked || loading}
                      onClick={handlePasteImport}
                    >
                      Import pasted JSON
                    </Button>
                  </div>
                </motion.div>
              )}
            </AnimatePresence>

            {entryError && (
              <div className="rounded-lg bg-destructive/10 px-3 py-2 text-center text-sm text-destructive-text">{entryError}</div>
            )}
            <p className="text-center text-xs text-muted-foreground">
              Accepts <code className="rounded bg-muted px-1.5 py-0.5 text-[11px]">.postman_collection.json</code> plus optional{' '}
              <code className="rounded bg-muted px-1.5 py-0.5 text-[11px]">.postman_environment.json</code> and{' '}
              <code className="rounded bg-muted px-1.5 py-0.5 text-[11px]">.postman_globals.json</code>, or a Bruno collection folder with{' '}
              <code className="rounded bg-muted px-1.5 py-0.5 text-[11px]">bruno.json</code> and{' '}
              <code className="rounded bg-muted px-1.5 py-0.5 text-[11px]">.bru</code> files.
            </p>
          </CardContent>
        </Card>

        <div className="mt-6 animate-fade-in">
          <Button
            variant="secondary"
            className="bg-foreground text-background shadow-xs hover:bg-foreground/90 hover:text-background"
            asChild
          >
            <Link to={samplesPath}>
              Try sample collections
              <ArrowRight className="ml-2 h-4 w-4" weight="fill" />
            </Link>
          </Button>
        </div>

        {savedCollections.length > 0 && onLoadSaved && (
          <div className="mt-6 w-full max-w-3xl animate-fade-in">
            <div className="mb-3 flex items-center justify-between gap-2">
              <p className="text-sm font-medium text-muted-foreground">Recently saved</p>
              {onOpenLibrary && (
                <Button variant="secondary" size="sm" className="h-7 text-xs" onClick={onOpenLibrary}>
                  View all
                </Button>
              )}
            </div>
            <div className="space-y-2">
              {savedCollections.slice(0, 5).map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => onLoadSaved(item.id)}
                  disabled={loading}
                  className="flex w-full items-center gap-3 rounded-xl bg-card px-4 py-3 text-left shadow-[0_8px_22px_hsl(var(--background)/0.25)] transition-colors hover:bg-card/85 disabled:opacity-60 dark:bg-muted/40 dark:shadow-none dark:hover:bg-muted/70"
                >
                  <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-muted/80">
                    <FileCode className="h-4 w-4 text-muted-foreground" weight="fill" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium">{item.name}</p>
                    <p className="mt-0.5 flex items-center gap-2 text-xs text-muted-foreground">
                      <span>{item.requestCount} requests</span>
                      <span aria-hidden>·</span>
                      <span className="inline-flex items-center gap-1">
                        <Clock className="h-3 w-3" weight="fill" />
                        {formatSavedAt(item.savedAt)}
                      </span>
                    </p>
                  </div>
                </button>
              ))}
            </div>
            {remainingSavedCount > 0 && (
              <p className="mt-3 text-center text-xs text-muted-foreground">
                +{remainingSavedCount} more saved collection{remainingSavedCount === 1 ? '' : 's'} in the full library.
              </p>
            )}
          </div>
        )}
      </main>
    </div>
  )
}
