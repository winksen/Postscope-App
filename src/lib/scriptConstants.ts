/**
 * Bounded constant propagation for Postman scripts. It reads a script as text and never runs it: only `const`, `let` and
 * `var` bindings whose value is built from string literals, template literals and other resolved bindings are followed.
 * Anything else (calls, property reads, loops, reassignment, unknown names) leaves the value unresolved, and an
 * unresolved value is never reported as a secret.
 *
 * Budgets: scripts over `MAX_SOURCE` characters are not propagated at all, at most `MAX_BINDINGS` bindings are read,
 * and an expression is limited to `MAX_TERMS` terms.
 */
export const MAX_SOURCE = 200_000
export const MAX_BINDINGS = 300
const MAX_TERMS = 24
const MAX_VALUE = 4_000

/** One literal fragment of a resolved value, as a range of the script source (quotes excluded). */
export interface Piece {
  start: number
  end: number
}

export interface Resolved {
  value: string
  pieces: Piece[]
}

export interface Bindings {
  map: Map<string, Resolved>
  /** True when a budget stopped the scan, so some bindings may be missing. */
  truncated: boolean
}

const BINDING = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*([^;\n]{1,400})/g
const IDENT = /^[A-Za-z_$][\w$]*$/

function isBudgetFree(source: string): boolean {
  return source.length <= MAX_SOURCE
}

/** Splits `expr` on top level `+`. Returns null when a quote or template is not closed. */
function splitTerms(expr: string): Array<{ text: string; offset: number }> | null {
  const terms: Array<{ text: string; offset: number }> = []
  let start = 0
  let quote = ''
  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i]
    if (quote) {
      if (ch === '\\') i += 1
      else if (ch === quote) quote = ''
    } else if (ch === '"' || ch === "'" || ch === '`') quote = ch
    else if (ch === '+') {
      terms.push({ text: expr.slice(start, i), offset: start })
      start = i + 1
    }
  }
  if (quote) return null
  terms.push({ text: expr.slice(start), offset: start })
  return terms.length <= MAX_TERMS ? terms : null
}

function resolveTerm(term: string, offset: number, base: number, env: Map<string, Resolved>): Resolved | null {
  const lead = term.length - term.trimStart().length
  const text = term.trim()
  if (!text) return null
  const at = base + offset + lead
  if (IDENT.test(text)) return env.get(text) ?? null
  const quote = text[0]
  if ((quote === '"' || quote === "'" || quote === '`') && text.length >= 2 && text.endsWith(quote)) {
    const inner = text.slice(1, -1)
    if (inner.includes('\\')) return null
    if (quote !== '`')
      return quote === inner[0] || !inner.includes(quote)
        ? { value: inner, pieces: inner ? [{ start: at + 1, end: at + 1 + inner.length }] : [] }
        : null
    // Template literal: only `${name}` of a resolved binding is allowed.
    let value = ''
    const pieces: Piece[] = []
    let last = 0
    for (const m of inner.matchAll(/\$\{\s*([A-Za-z_$][\w$]*)\s*\}/g)) {
      const literal = inner.slice(last, m.index)
      if (literal.includes('${')) return null
      if (literal) pieces.push({ start: at + 1 + last, end: at + 1 + (m.index ?? 0) })
      value += literal
      const ref = env.get(m[1])
      if (!ref) return null
      value += ref.value
      pieces.push(...ref.pieces)
      last = (m.index ?? 0) + m[0].length
    }
    const tail = inner.slice(last)
    if (tail.includes('${')) return null
    if (tail) pieces.push({ start: at + 1 + last, end: at + 1 + inner.length })
    return { value: value + tail, pieces }
  }
  return null
}

/** Resolves `expr` (text starting at source offset `base`) to a string, or null when any part is unknown. */
export function resolveExpression(expr: string, base: number, env: Map<string, Resolved>): Resolved | null {
  const terms = splitTerms(expr)
  if (!terms) return null
  let value = ''
  const pieces: Piece[] = []
  for (const term of terms) {
    const part = resolveTerm(term.text, term.offset, base, env)
    if (!part) return null
    value += part.value
    pieces.push(...part.pieces)
    if (value.length > MAX_VALUE) return null
  }
  return { value, pieces }
}

/** Reads the constant bindings of a script, in source order, so a binding can refer to earlier ones. */
export function readBindings(source: string): Bindings {
  const map = new Map<string, Resolved>()
  if (!isBudgetFree(source)) return { map, truncated: true }
  const declared = new Map<string, number>()
  const pending: Array<{ name: string; expr: string; base: number }> = []
  let truncated = false
  for (const match of source.matchAll(BINDING)) {
    if (pending.length >= MAX_BINDINGS) {
      truncated = true
      break
    }
    const name = match[1]
    declared.set(name, (declared.get(name) ?? 0) + 1)
    const exprStart = (match.index ?? 0) + match[0].length - match[2].length
    pending.push({ name, expr: match[2], base: exprStart })
  }
  for (const item of pending) {
    // A name declared twice, or assigned again later, is not a constant.
    if ((declared.get(item.name) ?? 0) > 1) continue
    const reassigned = new RegExp(`(?:^|[^\\w$.])${item.name.replace(/\$/g, '\\$')}\\s*(?:\\+|-|\\*)?=(?!=)`, 'g')
    if ((source.match(reassigned)?.length ?? 0) > 1) continue
    const resolved = resolveExpression(item.expr, item.base, map)
    if (resolved) map.set(item.name, resolved)
  }
  return { map, truncated }
}

/** The widest literal fragment of a resolved value: the range a redaction should replace. */
export function widestPiece(resolved: Resolved): Piece | null {
  let best: Piece | null = null
  for (const piece of resolved.pieces) if (!best || piece.end - piece.start > best.end - best.start) best = piece
  return best
}

/** The leading expression of `text`: everything up to the first top level `,`, `)`, `}`, `]` or `;`. Quoted text is skipped whole. */
export function leadingExpression(text: string): string {
  let quote = ''
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (quote) {
      if (ch === '\\') i += 1
      else if (ch === quote) quote = ''
    } else if (ch === '"' || ch === "'" || ch === '`') quote = ch
    else if (ch === ',' || ch === ')' || ch === '}' || ch === ']' || ch === ';') return text.slice(0, i)
  }
  return text
}
