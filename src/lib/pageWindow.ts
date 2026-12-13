/** How much of a long list is rendered: a first page, then steps the user asks for. */
export const PAGE_SIZE = 50

export interface PageWindow {
  shown: number
  remaining: number
  /** Size of the next step, 0 when everything is shown. */
  next: number
}

export function pageWindow(total: number, requested: number, size = PAGE_SIZE): PageWindow {
  const shown = Math.min(total, Math.max(size, requested))
  return { shown, remaining: total - shown, next: Math.min(size, total - shown) }
}
