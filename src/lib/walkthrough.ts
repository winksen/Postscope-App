import { readStorage, removeStorage, writeStorage } from './safeStorage'

/**
 * The guided first finding (V0.4.32): a short, dismissible walkthrough that takes a new user from a built-in sample to
 * a reviewed fix. It only exists for built-in samples. A real import clears the sample marker, so sample data and real
 * data are never mixed up, and nothing the walkthrough records leaves the browser.
 */
export const WALKTHROUGH_STEPS = [
  {
    id: 'privacy',
    title: 'Know what happened to the file',
    body: 'This is a built-in sample. It was loaded from this site and analysis runs in your browser: nothing was uploaded. Your own files are analyzed the same way and are never marked as samples.',
    auto: true,
  },
  {
    id: 'evidence',
    title: 'Open a finding and read its evidence',
    body: 'Go to Security, pick a finding and read the evidence: where it was found and a masked preview. Values are never shown in full.',
    auto: false,
  },
  {
    id: 'manual',
    title: 'Do the part that cannot be automated',
    body: 'Repairs remove a secret from the file. They do not revoke it. Rotate or revoke the credential with its provider, then mark this step done.',
    auto: false,
  },
  {
    id: 'download',
    title: 'Download the repaired copy',
    body: 'Open Repair, review the field changes and download the repaired copy. The original stays untouched.',
    auto: false,
  },
] as const

export type WalkthroughStepId = (typeof WALKTHROUGH_STEPS)[number]['id']
export type WalkthroughEvent = Exclude<WalkthroughStepId, 'privacy'>

const SAMPLE_KEY = 'postscope.sample'
const STATE_KEY = 'postscope.walkthrough'

export interface WalkthroughState {
  /** The walkthrough was dismissed for good. */
  dismissed: boolean
  done: WalkthroughStepId[]
}

const EMPTY: WalkthroughState = { dismissed: false, done: [] }
const IDS = new Set<string>(WALKTHROUGH_STEPS.map((step) => step.id))
const listeners = new Set<() => void>()

function notify(): void {
  for (const listener of listeners) listener()
}

export function subscribeWalkthrough(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** Marks the session as showing a built-in sample. Called when a sample is loaded. */
export function markSampleLoaded(id: string): void {
  writeStorage(SAMPLE_KEY, id, 'session')
  notify()
}

/** Called when a real file is imported or the analysis is reset: the walkthrough never applies to real data. */
export function clearSampleMarker(): void {
  removeStorage(SAMPLE_KEY, 'session')
  notify()
}

export function isSampleSession(): boolean {
  return readStorage(SAMPLE_KEY, 'session') !== null
}

export function readWalkthrough(): WalkthroughState {
  try {
    const raw = JSON.parse(readStorage(STATE_KEY) ?? 'null') as Partial<WalkthroughState> | null
    if (!raw || typeof raw !== 'object') return EMPTY
    const done = Array.isArray(raw.done) ? raw.done.filter((id): id is WalkthroughStepId => typeof id === 'string' && IDS.has(id)) : []
    return { dismissed: raw.dismissed === true, done: [...new Set(done)] }
  } catch {
    return EMPTY
  }
}

function save(state: WalkthroughState): void {
  writeStorage(STATE_KEY, JSON.stringify(state))
  notify()
}

/** Records that the user did something a step is waiting for. Ignored outside a sample session. */
export function recordWalkthroughEvent(event: WalkthroughEvent): void {
  if (!isSampleSession()) return
  const state = readWalkthrough()
  if (state.dismissed || state.done.includes(event)) return
  save({ ...state, done: [...state.done, event] })
}

export function dismissWalkthrough(): void {
  save({ ...readWalkthrough(), dismissed: true })
}

/** Starts again, for a user who dismissed it or wants to repeat the tour. */
export function restartWalkthrough(): void {
  save({ dismissed: false, done: [] })
}

export interface WalkthroughView {
  visible: boolean
  steps: Array<{ id: WalkthroughStepId; title: string; body: string; done: boolean; current: boolean }>
  completed: boolean
  doneCount: number
}

/** What to show. The first step is complete as soon as the sample is on screen; the first open step is the current one. */
export function walkthroughView(state: WalkthroughState, sample: boolean): WalkthroughView {
  const done = new Set<string>(['privacy', ...state.done])
  let currentTaken = false
  const steps = WALKTHROUGH_STEPS.map((step) => {
    const complete = done.has(step.id)
    const current = !complete && !currentTaken
    if (current) currentTaken = true
    return { id: step.id, title: step.title, body: step.body, done: complete, current }
  })
  return {
    visible: sample && !state.dismissed,
    steps,
    completed: steps.every((step) => step.done),
    doneCount: steps.filter((step) => step.done).length,
  }
}
