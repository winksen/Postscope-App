/** The project the person works in, remembered per browser. Library calls name it so the server can authorize them. */
const KEY = 'postscope.project'
const OPEN_KEY = 'postscope.openCollection'

export function getSelectedProject(): string | null {
  try {
    const value = window.localStorage.getItem(KEY)
    return value && /^prj_[0-9a-f]{16}$/.test(value) ? value : null
  } catch {
    return null
  }
}

export function setSelectedProject(id: string | null): void {
  try {
    if (id) window.localStorage.setItem(KEY, id)
    else window.localStorage.removeItem(KEY)
  } catch {
    /* storage unavailable: the person picks the project again next time */
  }
}

/** Hands a collection from the workspace to the analyzer, which opens it on load. */
export function requestOpen(id: string): void {
  try {
    window.sessionStorage.setItem(OPEN_KEY, id)
  } catch {
    /* ignored */
  }
}

export function takeRequestedOpen(): string | null {
  try {
    const id = window.sessionStorage.getItem(OPEN_KEY)
    window.sessionStorage.removeItem(OPEN_KEY)
    return id
  } catch {
    return null
  }
}
