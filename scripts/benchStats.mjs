/** Small statistics helpers for scripts/bench.mjs, kept apart so tests can check the budget decision itself. */

export function median(values) {
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}

/** Nearest-rank percentile (p in 0..100). With few samples the 95th percentile is the slowest run, and says so. */
export function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b)
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length))
  return sorted[rank - 1]
}

/** The change of `value` against `base` as a fraction, and whether it is above the allowed tolerance. */
export function compareToBaseline(value, base, tolerance) {
  if (!base) return { change: null, exceeded: false }
  const change = (value - base) / base
  return { change, exceeded: change > tolerance }
}

/** Budgets: where each one lives in the result, its label, and how much worse than the baseline fails. */
export const TOLERANCES = { default: 0.2, p95: 0.5, memory: 0.3 }
